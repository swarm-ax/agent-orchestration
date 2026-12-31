tell() {
  if [ -n "${node_need:-}" ]; then
    # shellcheck disable=SC2154 # The entry point supplies scripts.
    printf 'action: %s; %s. Run sh "%s/orch" install on a connected host or follow references/no-python.md\n' "$1" "$node_need" "$scripts" >&2
  else
    printf 'action: %s. Run sh "%s/orch" install on a connected host or follow references/no-python.md\n' "$1" "$scripts" >&2
  fi
}

# An install that holds the lock records the reason (fields.ts) first.
manual() {
  if "$held"; then outcome "${2:-error}"; fi
  tell "$1"
  exit 1
}

# A signed engine that cannot be had fails closed: the engine of another
# fingerprint never runs in its place. No binary is known yet, so the health
# record's sha256 holds the fingerprint.
unsigned() {  # reason note action
  if "$held"; then
    if [ -n "$id" ]; then version=$(skill_version) target=$host sha=$id; fi
    outcome "$1"
  fi
  printf 'note: %s\naction: %s\n' "$2" "$3" >&2
  exit 1
}

rejected() {
  unsigned provenance "signed engine verification failed for fingerprint $(short_id) (${why:-no usable engine in the signed answer})" \
    "do not bypass verification; inspect the release attestation or update the skill copy and retry sh \"$scripts/orch\" install"
}

short_id() { printf '%s' "${id%"${id#????????????}"}"; }

skill_version() {
  sed -n '1{/^---$/!q;};1d;/^---$/q;s/^  version: *"\([0-9.]*\)" *$/\1/p' "$skill/SKILL.md" 2>/dev/null | sed 1q
}

# The last outcome of an install that held the lock, as `board` reads it. A
# failed background install also waits 10 minutes, then 1 hour, and its first
# failure leaves .told for one later call to report.
outcome() {
  if [ "$1" = ok ]; then
    rm -f "${pending:-$entry}/.retry" "${pending:-$entry}/.told"
    set -- installed native null
  else
    if "$background" && now=$(date +%s); then
      if [ "$1" = not_published ]; then
        # Publication takes minutes: retry soon, and leave nothing to report,
        # not even an earlier failure.
        rm -f "${pending:-$entry}/.told"
        printf '%s %s %s\n' $((now + 300)) "$count" "$1" >"${pending:-$entry}/.retry"
      else
        printf '%s %s %s\n' $((now + (count ? 3600 : 600))) $((count + 1)) "$1" >"${pending:-$entry}/.retry"
        [ "$count" != 0 ] || : >"${pending:-$entry}/.told"
      fi
    fi
    set -- fallback python "\"$1\""
  fi
  [ -n "$target" ] || return 0
  # The record is about the native engine: `board` accepts no other target.
  [ "$target" != node-bundle ] || signed_row "$host" && [ "$target" != node-bundle ] || return 0
  stamp=$(date -u +%Y-%m-%dT%H:%M:%SZ) || return 0
  # shellcheck disable=SC2154 # The entry point supplies cache.
  health=$(mktemp "$cache/orch.tmp.XXXXXXXX") || return 0
  # shellcheck disable=SC2015 # Either the health record write or its publication can fail.
  printf '{"schema":1,"status":"%s","engine":"%s","reason":%s,"version":"%s","target":"%s","sha256":"%s","updated_at":"%s"}\n' \
    "$1" "$2" "$3" "$version" "$target" "$sha" "$stamp" >"$health" && mv -f "$health" "$cache/native.health.json" ||
    rm -f "$health"
}

# Whether <entry>/.retry (next allowed time, failures, last reason) lets a
# background install try now.
due() {
  count=0
  reason=error
  [ -f "${pending:-$entry}/.retry" ] || return 0
  { IFS=' ' read -r next count reason <"${pending:-$entry}/.retry"; } 2>/dev/null || :
  case $count in ''|*[!0-9]*) count=0 ;; esac
  case $next in ''|*[!0-9]*) return 0 ;; esac
  now=$(date +%s) || return 0
  [ "$next" -le "$now" ] || [ "$next" -gt $((now + 3600)) ]
}

read_assets_runtime() {
  choice='' engine_pin='' what='' edit='Make it a readable file' setting=preferences.runtime.engine_install
  assets=${AGENT_ORCHESTRATION_ASSETS:-${HOME:+$HOME/.config/agent-orchestration/assets.yaml}}
  if [ -z "$assets" ]; then what=assets.yaml edit='Set HOME or AGENT_ORCHESTRATION_ASSETS'; return 1; fi
  [ -e "$assets" ] || [ -h "$assets" ] || return 0
  what=$assets
  if [ ! -f "$assets" ]; then engine_pin=python; return 1; fi
  # Every line naming either word in any form: the YAML readers take a key
  # only from the text of one grep line, never from escapes.
  lines=$(LC_ALL=C grep -n -E -e '(^|[^[:alnum:]_])engine(_install)?([^[:alnum:]_]|$)' -- "$assets" 2>/dev/null)
  case $? in 0) ;; 1) what=; return 0 ;; *) engine_pin=python; return 1 ;; esac
  case $lines in [0-9]*) ;; *) engine_pin=python; return 1 ;; esac # grep shows no line of a binary file
  edit='Write engine_install and engine at most once each as a plain line such as "engine_install: auto", name them elsewhere only in comments with no quote before them, keep those lines printable ASCII within 512 bytes,'
  # The readers also end a line at CR, VT, FF, NEL or U+2028 and strip Unicode
  # spaces, so only a printable ASCII line reads the same here. Split by IFS:
  # a pattern over a long line takes quadratic time.
  ascii=' !"#$%&'\''()*+,./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\]^_`abcdefghijklmnopqrstuvwxyz{|}~-'
  case $- in *f*) glob= ;; *) glob=1; set -f ;; esac
  seen='' bad='' IFS='
'
  for line in $lines; do
    text=${line#*:}
    if [ "${#text}" -gt 512 ]; then bad=${bad:-${line%%:*}} engine_pin=python; break; fi
    case $text in *[!"$ascii"]*) bad=${bad:-${line%%:*}} engine_pin=python; break ;; esac
    raw=$text
    text=${text#"${text%%[! ]*}"}
    text=${text%% \#*}
    text=${text%"${text##*[! ]}"}
    case $text in
      \#*) continue ;;
      'engine_install: auto') key=install ;;
      'engine_install: ask'|'engine_install: off') key=install choice=${choice:-${text#*: }} ;;
      'engine: python') key=engine choice=python engine_pin=python ;;
      'engine: hybrid'|'engine: ts') key=engine ;;
      *[\"\']*|*engine*) key=unread ;;
      *) continue ;; # named only in the comment
    esac
    if [ -z "$bad" ]; then
      case "$seen $key" in *unread*|*install*install*|*engine*engine*) bad=${line%%:*} ;; esac
      seen="$seen $key"
    fi
    if [ "$key" = unread ] && [ -z "$engine_pin" ]; then
      scan=$raw
      while :; do
        case $scan in *engine_install*) scan="${scan%%engine_install*} ${scan#*engine_install}" ;; *) break ;; esac
      done
      case $scan in *engine*) engine_pin=python ;; esac
    fi
    if [ -n "$bad" ] && [ "$engine_pin" = python ]; then break; fi
  done
  unset IFS
  [ -z "$glob" ] || set +f
  [ -z "$bad" ] || { what="line $bad of $assets"; return 1; }
  what=
  [ -z "$choice" ]
}

# Whether a miss may download (preferences.runtime.engine_install): AO_ENGINE_INSTALL,
# else one grep of assets.yaml for the words engine_install and engine. No
# setting is auto. Only the plain line `engine_install: auto` allows it and
# `engine: python` forbids it; so does any line naming either word that is not
# such a plain line or a comment, which sets what and edit for `check`.
wanted() {
  choice='' engine_pin='' what='' edit='Make it a readable file' setting=preferences.runtime.engine_install
  case ${AO_ENGINE_INSTALL:-} in
    auto) return 0 ;;
    ask|off) choice=$AO_ENGINE_INSTALL setting=AO_ENGINE_INSTALL; return 1 ;;
    ?*) what=AO_ENGINE_INSTALL edit='Set it to auto, ask or off, or unset it,'; return 1 ;;
  esac
  read_assets_runtime
}

python_pinned() {
  read_assets_runtime || :
  [ "$engine_pin" = python ]
}

# The signed engine is the default; AO_ENGINE_FINGERPRINT=0 leaves only engine.txt.
signed_on() { [ "${AO_ENGINE_FINGERPRINT:-}" != 0 ]; }

# The Node bundle to run: the verified one of the signed record, else a
# scripts/engine.mjs that an older skill or a fixture carries.
has_bundle() {
  if [ -z "$bundle" ]; then
    bundle=$scripts/engine.mjs
    if signed_on; then bundle=$(signed_bundle) || bundle=$scripts/engine.mjs; fi
  fi
  [ -f "$bundle" ] && [ -r "$bundle" ] && [ -s "$bundle" ]
}

# Runs in a subshell, so that the caller keeps its own version, entry and native.
signed_bundle() {
  read_record && signed_row node-bundle && verified 2>/dev/null && printf '%s\n' "$native"
}

# Check Node >= 26 before loading the bundle: older Node fails while
# linking node:sqlite with an unclear error. AO_NODE overrides node when it is
# an absolute path to a usable executable; otherwise it is ignored.
node_ok() {
  node_bin='' node_ver='' node_need=''
  has_bundle && node_26
}

node_26() {
  node_at_least 26
}

node_at_least() {
  node_bin='' node_ver='' node_need='' node_reason=''
  if [ -n "${AO_NODE:-}" ]; then
    case $AO_NODE in /*) if usable "$AO_NODE"; then node_bin=$AO_NODE; fi ;; esac
  fi
  if [ -z "$node_bin" ]; then
    node_bin=$(command -v node 2>/dev/null) || node_bin=
  fi
  [ -n "$node_bin" ] || { node_reason=node_missing; node_need="Node $1+ is not available"; return 1; }
  node_ver=$(LC_ALL=C "$node_bin" --version </dev/null 2>/dev/null) || node_ver=
  case $node_ver in
    v[0123456789]*.[0123456789]*.[0123456789]*)
      case $node_ver in
        *[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._+-]*) ;;
        *)
          node_major=${node_ver#v}
          node_major=${node_major%%.*}
          node_minor=${node_ver#*.}
          node_minor=${node_minor%%.*}
          node_patch=${node_ver#*.*.}
          node_patch=${node_patch%%[-+]*}
          case $node_major:$node_minor:$node_patch in
            :*|0*:*:*|*[!0123456789:]*|?????*:*:*|*:*:|*::*) ;;
            *) if [ "$node_major" -ge "$1" ]; then return 0; fi ;;
          esac ;;
      esac ;;
  esac
  if [ -z "$node_ver" ]; then
    node_ver=unknown
  else
    case $node_ver in *[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._+-]*) node_ver=invalid ;; esac
    [ "${#node_ver}" -le 32 ] || node_ver=invalid
  fi
  node_reason=node_too_old
  node_need="Node $1+ is required (found: $node_ver)"
  return 1
}

run_node_exec() {
  export _AO_NODE_REASON="$1"
  [ "$1" != disabled ] || unset AO_NATIVE
  shift
  # shellcheck disable=SC2154 # The entry point supplies root.
  if [ -f "$root/engine/bridge.py" ] || [ -f "$root/engine/src/cli.ts" ]; then
    AO_ENGINE_DIR=$root/engine
    export AO_ENGINE_DIR
  else
    unset AO_ENGINE_DIR
  fi
  exec "$node_bin" "$bundle" "$@"
}

# On a miss with no Python, answer on the Node 26 bundle instead of waiting.
# Start the detached install when allowed so a later call gets the binary.
try_node_miss() {
  has_bundle || return 1
  read_assets_runtime || :
  [ "$engine_pin" != python ] || return 1
  node_ok || return 1
  node_reason=absent
  if [ -n "${AO_OFFLINE:-}" ] || ! { command -v curl || command -v wget; } >/dev/null; then
    node_reason=offline
  elif ! clean_cache; then
    node_reason=sandbox
  else
    dir=${pending:-$entry}
    while [ -n "$dir" ] && [ ! -d "$dir" ]; do dir=${dir%/*}; done
    if [ ! -w "${dir:-/}" ]; then
      node_reason=sandbox
    else
      if [ -n "${AO_ENGINE_INSTALL:-}" ]; then
        if wanted; then want_ok=true; else want_ok=false; fi
      elif [ -z "$what" ] && [ -z "$choice" ]; then
        want_ok=true
      else
        want_ok=false
      fi
      if ! "$want_ok"; then
        if [ -n "${AO_ENGINE:-}" ]; then
          if [ -n "$what" ]; then
            [ "${1:-}" != check ] || printf 'action: the launcher cannot read %s, so it downloads no engine. %s and rerun scripts/orch check\n' "$what" "$edit" >&2
          elif [ "$choice" = ask ] && { asked || [ "${1:-}" = check ]; }; then
            tell "the pinned engine is not installed and $setting is ask; set it to auto to download it in the background"
          fi
        fi
        node_reason=blocked
      else
        if due; then ready=true; else ready=false; fi
        if [ -f "${pending:-$entry}/.told" ] && rm "${pending:-$entry}/.told" 2>/dev/null; then
          tell "$(failure)"
        fi
        if "$ready"; then
          probe=true
          if safe_install_cache 2>/dev/null; then
            if [ ! -e "${pending:-$entry}/.install" ] || stale "${pending:-$entry}/.install"; then
              spawn_install
            fi
            node_reason=absent
          else
            node_reason=sandbox
          fi
        else
          case $reason in
            offline) node_reason=offline ;;
            sandbox) node_reason=sandbox ;;
            not_published) node_reason=absent ;;
            *) node_reason=blocked ;;
          esac
        fi
      fi
    fi
  fi
  run_node_exec "$node_reason" "$@"
}

# Under ask, the one call that creates <entry>/.asked for this engine version
# reports the missing engine, as the one that removes .told reports a failure.
# It prepares the cache folders as an install would.
asked() {
  [ ! -e "${pending:-$entry}/.asked" ] && (umask 077; prepare_asked && set -C && : >"${pending:-$entry}/.asked") 2>/dev/null
}

prepare_asked() {
  install=true probe=false safe_install_cache
}

# A miss: start one detached install and let the fallback answer at once. No
# attempt and no output offline, without curl or wget, or with a cache that we
# cannot write or the install would refuse, nor unless wanted() allows it. The
# one call that removes .told reports the failure; `check` also reports what
# wanted() refused.
background() {
  bg_started=false
  [ -z "${AO_OFFLINE:-}" ] && { command -v curl || command -v wget; } >/dev/null || return 0
  clean_cache || return 0
  dir=${pending:-$entry}
  while [ -n "$dir" ] && [ ! -d "$dir" ]; do dir=${dir%/*}; done
  [ -w "${dir:-/}" ] || return 0
  if ! wanted; then
    if [ -n "${AO_ENGINE:-}" ]; then
      if [ -n "$what" ]; then
        [ "$1" != check ] || printf 'action: the launcher cannot read %s, so it downloads no engine. %s and rerun scripts/orch check\n' "$what" "$edit" >&2
      elif [ "$choice" = ask ] && { asked || [ "$1" = check ]; }; then
        tell "the pinned engine is not installed and $setting is ask; set it to auto to download it in the background"
      fi
    fi
    return 0
  fi
  if due; then ready=true; else ready=false; fi
  if [ -f "${pending:-$entry}/.told" ] && rm "${pending:-$entry}/.told" 2>/dev/null; then
    tell "$(failure)"
  fi
  "$ready" || return 0
  # A live install holds the lock: a later miss starts nothing until it is old.
  if [ -e "${pending:-$entry}/.install" ] && ! stale "${pending:-$entry}/.install"; then bg_started=true; return 0; fi
  probe=true
  safe_install_cache 2>/dev/null || return 0
  if lacks_node; then
    [ "$1" != check ] || tell "$(failure)"
    return 0
  fi
  bg_started=true
  # Python closes every inherited descriptor above 2 (sh can name only 0-9) and
  # starts a session of its own, so no harness pipe or wrapper's flock waits for
  # the download.
  if has_python; then
    python3 -I -S -c 'import subprocess as s, sys
s.Popen(["sh", sys.argv[1], "install", "--background"], stdin=s.DEVNULL, stdout=s.DEVNULL,
        stderr=s.DEVNULL, start_new_session=True)' "$scripts/orch" 2>/dev/null || :
  else
    spawn_install
  fi
}

has_python() {
  command -v python3 >/dev/null && [ -f "$scripts/orch.py" ]
}

python_cli() {
  unset _AO_RELEASED
  # --rpc reaches the engine dispatch even without Python; its fallback must still honor the refusal.
  if [ "${1:-}" = --rpc ] && { [ "${AO_ALLOW_PYTHON:-}" = 0 ] || ! has_python; }; then
    printf 'error: --rpc requires Node 26+ or a native engine when Python is unavailable or AO_ALLOW_PYTHON=0\naction: install Node 26+ or set AO_NODE=/path/to/node, or set AO_BIN_PATH=/path/to/orch\n' >&2
    exit 1
  fi
  if has_python; then
    exec python3 "$scripts/orch.py" "$@"
  fi
  manual 'Python or the engine is unavailable'
}

# Sleep half a second where sleep accepts decimals, else one second.
nap() {
  if [ -n "${nap_cmd:-}" ]; then
    $nap_cmd
    waited=$((waited + nap_ms))
  elif sleep 0.5 2>/dev/null; then
    nap_cmd='sleep 0.5'
    nap_ms=500
    waited=$((waited + 500))
  else
    nap_cmd='sleep 1'
    nap_ms=1000
    sleep 1
    waited=$((waited + 1000))
  fi
}

# What to tell about the last background failure in $reason.
failure() {
  case $reason in
    (node_missing|node_too_old) printf '%s: %s' "$reason" "$node_first" ;;
    (not_published) printf 'no signed engine is published yet for this skill copy' ;;
    (''|*[!a-z_]*) printf 'the background engine download failed (error)' ;;
    (*) printf 'the background engine download failed (%s)' "$reason" ;;
  esac
}
node_first='Node 18+ is required to verify the signed engine on first install; install Node 18+ or set AO_NODE=/path/to/node'

# Whether the install of a signed engine would stop for lack of Node 18+. Asked
# before it starts, so that no .retry delays the call after Node is installed.
lacks_node() {
  [ -n "$pending" ] && ! legacy_pin || return 1
  reason=$(node_at_least 18 || printf '%s' "$node_reason")
  [ -n "$reason" ]
}

# Clear .told when reporting a failed background install so a later fallback
# call does not repeat it.
report_failed() {
  rm -f "${pending:-$entry}/.told" 2>/dev/null || :
  manual "$(failure)"
}

# Detach the shared install into its own session (or process group without
# setsid) and close descriptors 3-9 that POSIX sh can name.
spawn_install() {
  (
    exec 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-
    if command -v setsid >/dev/null; then
      setsid sh "$scripts/orch" install --background </dev/null >/dev/null 2>&1 &
    else
      set -m
      sh "$scripts/orch" install --background </dev/null >/dev/null 2>&1 &
    fi
  )
}

# Wait on a host with no Python fallback: start one shared background install,
# poll the verified marker up to AO_ENGINE_WAIT_SECONDS (default 60), stop
# early on failure, then run the verified binary.
wait_install() {
  [ -z "${AO_OFFLINE:-}" ] || manual 'Python is unavailable and AO_OFFLINE is set'
  { command -v curl || command -v wget; } >/dev/null || manual 'Python is unavailable; install curl or wget'
  clean_cache || manual 'Python is unavailable; choose a private, owned absolute AO_BIN_CACHE_DIR without symlinks'
  dir=${pending:-$entry}
  while [ -n "$dir" ] && [ ! -d "$dir" ]; do dir=${dir%/*}; done
  [ -w "${dir:-/}" ] || manual 'Python is unavailable; choose a writable AO_BIN_CACHE_DIR'
  if ! wanted; then
    if [ -n "$what" ]; then
      manual "the launcher cannot read $what, so it downloads no engine. $edit and retry"
    elif [ "$choice" = ask ]; then
      asked || :
      manual "the pinned engine is not installed and $setting is ask; set it to auto to download it"
    elif [ "$choice" = python ]; then
      manual 'Python is unavailable and preferences.runtime.engine is python'
    else
      manual "Python is unavailable and $setting is $choice"
    fi
  fi
  ! [ -f "${pending:-$entry}/.retry" ] || due || report_failed
  probe=true
  safe_install_cache 2>/dev/null || manual "Python is unavailable; ${problem:-choose a private, owned absolute AO_BIN_CACHE_DIR without symlinks}"
  if [ ! -e "${pending:-$entry}/.install" ] || stale "${pending:-$entry}/.install"; then
    ! lacks_node || manual "$(failure)"
    spawn_install
  fi
  wait_seconds=${AO_ENGINE_WAIT_SECONDS:-60}
  case $wait_seconds in ''|*[!0-9]*|????????*) wait_seconds=60 ;; esac
  while [ "${wait_seconds#0}" != "$wait_seconds" ] && [ "$wait_seconds" != 0 ]; do
    wait_seconds=${wait_seconds#0}
  done
  start=$(date +%s 2>/dev/null) || start=
  case $start in ''|*[!0-9]*) start= ;; esac
  waited=0
  limit=$((wait_seconds * 1000))
  nap_cmd=
  nap_ms=0
  while :; do
    [ -z "$pending" ] || run_signed_cached "$@"
    [ -z "$native" ] || { verified 2>/dev/null && run_native "$native" "$@"; }
    ! [ -f "${pending:-$entry}/.retry" ] || due || report_failed
    [ "$waited" -lt "$limit" ] || break
    if [ -n "$start" ] && cur=$(date +%s 2>/dev/null); then
      case $cur in ''|*[!0-9]*) ;; *) [ "$cur" -lt $((start + wait_seconds)) ] || break ;; esac
    fi
    nap
  done
  manual "timed out waiting ${wait_seconds}s for the engine download"
}

# Walk from a trusted parent. A sticky shared ancestor (e.g. /tmp) protects
# existing entries. The cache itself and everything below must be ours.
trusted() {
  [ ! -h "$1" ] || return 1
  # shellcheck disable=SC2154 # The entry point supplies os.
  case $os in
    Darwin) info=$(stat -f '%u %Lp' "$1") || return 1 ;;
    *) info=$(stat -c '%u %a' "$1") || return 1 ;; # portable-shell: GNU stat branch
  esac
  permissions "$1" "$2" "${info% *}" "${info#* }"
}

permissions() {
  owner=$3
  perm=$4
  if [ "$2" = parent ]; then
    [ "$owner" = 0 ] || [ "$owner" = "$uid" ] || return 1
    [ $((0$perm & 01000)) -eq 0 ] || return 0
  else
    [ "$owner" = "$uid" ] || return 1
  fi
  [ $((0$perm & 022)) -eq 0 ] && return 0
  if [ "$owner" = "$uid" ]; then problem="remove shared write access with chmod go-w \"$1\""; fi
  return 1
}

# Our own tools created this folder under umask 002 (the Ubuntu default), so it
# is group-writable. `install` takes that access back from a folder we own that
# is named agent-orchestration or lies below one. A parent such as ~/.cache, a
# link or another owner's folder is still refused, and the binary is hashed again.
private() {
  # shellcheck disable=SC3067 # Supported launcher shells implement test -O.
  { [ "$install" = true ] || "$probe"; } && [ ! -h "$1" ] && [ -O "$1" ] || return 1
  case $1 in */agent-orchestration|*/agent-orchestration/*) "$probe" || chmod go-w "$1" 2>/dev/null ;; *) return 1 ;; esac
}

# A probe (the miss path) accepts what the install would accept, and changes nothing.
directory() {
  [ -d "$1" ] || {
    [ ! -h "$1" ] || return 1
    ! "$probe" || return 0  # the install creates it and checks it then
    [ "$install" = true ] || return 1
    mkdir "$1" 2>/dev/null || [ -d "$1" ] || return 1
  }
  trusted "$1" "$2" && return 0
  private "$1" && problem= && { "$probe" || trusted "$1" "$2"; }
}

# An absolute path with no empty, `.` or `..` component.
clean_cache() {
  case $cache/ in *//*|*/../*|*/./*) return 1 ;; /?*) ;; *) return 1 ;; esac
}

safe_cache() {
  clean_cache || return 1
  uid=$(id -u) || return 1
  rest=${cache#/}
  parent=
  while [ "${rest#*/}" != "$rest" ]; do
    parent=$parent/${rest%%/*}
    rest=${rest#*/}
    directory "$parent" parent || return 1
  done
  directory "$cache" private && directory "$cache/$version" private && directory "$entry" private
}

# Before the signed answer supplies an asset path, misses share an identity
# directory for the install lock and retry state.
safe_install_cache() {
  if [ -z "$pending" ]; then
    safe_cache
  else
    saved_version=$version saved_entry=$entry
    version=signed entry=$pending
    cache_status=0
    safe_cache || cache_status=$?
    version=$saved_version entry=$saved_entry
    return "$cache_status"
  fi
}

metadata() {
  case $os in
    Darwin) stat -f '%u %Lp %d %i %z %Fm %Fc' "$@" ;;
    *) fmt='%u %a %d %i %s %y %z'
       if command -v busybox >/dev/null; then TZ=UTC0 exec busybox stat -c "$fmt" "$@" # portable-shell: GNU stat branch
       else TZ=UTC0 exec stat -c "$fmt" "$@"; fi ;; # portable-shell: GNU stat branch
  esac
}

# One stat call covers both files and every ancestor. Read the marker only
# after checking the entire path. No timestamps from directories enter it.
verified() {
  usable "$native" && [ -f "$marker" ] || return 1
  case $cache/ in *//*|*/../*|*/./*) return 1 ;; /*) ;; *) return 1 ;; esac
  set -- "$marker" "$native"
  dir=$entry
  while [ -n "$dir" ]; do
    [ ! -h "$dir" ] || return 1
    set -- "$@" "$dir"
    dir=${dir%/*}
  done
  # shellcheck disable=SC3067 # Supported launcher shells implement test -O.
  [ -O "$marker" ] || return 1
  rows=$(metadata "$@") || return 1
  uid=${rows%% *}
  newline='
'
  kind=private
  for file do
    [ ! -h "$file" ] || return 1
    row=${rows%%"$newline"*}
    rows=${rows#*"$newline"}
    user=${row%% *}
    row=${row#* }
    mode=${row%% *}
    identity=${row#* }
    permissions "$file" "$kind" "$user" "$mode" || return 1
    if [ "$file" = "$native" ]; then expected="$sha $user $mode $identity"; fi
    if [ "$file" = "$cache" ]; then kind=parent; fi
  done
  IFS= read -r actual <"$marker" && [ "$actual" = "$expected" ]
}

portable_sha256() {
  if command -v sha256sum >/dev/null; then
    sha256sum
  else
    shasum -a 256
  fi
}

digest_ok() {
  sum=$(portable_sha256 <"$1") || return 1
  [ "${sum%% *}" = "$sha" ] || return 1
  [ -z "$bytes" ] || [ "$(($(wc -c <"$1")))" -eq "$bytes" ]
}

publish_pin() {
  [ ! -h "$native" ] && [ ! -d "$native" ] || return 1
  # A contender may have installed the pin while we downloaded it.
  if usable "$native" && trusted "$native" private && digest_ok "$native"; then
    rm -f "$tmp" || return 1
  else
    mv -f "$tmp" "$native" || return 1
  fi

  # Two installers can both decide to rename. If a late marker describes
  # a displaced inode, refresh it from the installed file without downloading.
  for _publication in 1 2 3 4; do
    usable "$native" && trusted "$native" private || return 1
    identity=$(metadata "$native") && digest_ok "$native" || return 1
    tmp=$(mktemp "$entry/.verified.XXXXXXXX") || manual 'cannot create marker' sandbox
    # shellcheck disable=SC2015 # Any marker write or publication failure needs the same diagnostic.
    printf '%s %s\n' "$sha" "$identity" >"$tmp" && [ ! -d "$marker" ] &&
      mv -f "$tmp" "$marker" || manual 'cannot publish marker' sandbox
    verified && return 0
  done
  return 1
}

self_check() {
  if [ "$target" = node-bundle ]; then "$node_bin" "$1" --self-check; else "$1" --self-check; fi
}

# A signed answer also names the sources that the engine must report.
check_sources() {
  [ -n "$source_hash" ] || return 0
  report=$(self_check "$1") || manual 'engine self-check failed' skew
  case $report in
    *"\"source_hash\":\"$source_hash\""*) ;;
    *) manual 'the engine was built from other sources' skew ;;
  esac
}

unreachable() {
  manual "download failed: cannot reach $1; connect to the network and rerun the install" offline
}

ensure_engine() {
  if ! verified || ! digest_ok "$native"; then fetch_pin; else check_sources "$native"; fi
}

fetch_pin() {
  base=${AO_RELEASE_BASE_URL:-https://github.com/swarm-ax/agent-orchestration/releases/download}
  case $base in https://*|http://127.0.0.1:*|http://localhost:*) ;; *) manual 'set AO_RELEASE_BASE_URL to an HTTPS mirror' ;; esac
  release=engine-v$version
  [ -z "$source_hash" ] || release=engine-src-$source_hash
  asset=$target
  [ "$target" != node-bundle ] || asset=node.mjs
  url=${base%/}/$release/agent-orchestration-$asset
  tmp=$(mktemp "$entry/.orch.XXXXXXXX") || manual 'choose a writable AO_BIN_CACHE_DIR' sandbox
  if command -v curl >/dev/null; then
    curl -q -fsSL --connect-timeout 10 "$url" >"$tmp" || unreachable "$release"
  else
    wget -T 30 -t 1 -qO- "$url" >"$tmp" || unreachable "$release"
  fi
  digest_ok "$tmp" || manual 'SHA-256 mismatch, check the release mirror' sha_mismatch
  if [ "$target" = node-bundle ]; then  # Node reads a file as a module by its suffix
    staged=$tmp
    tmp=$tmp.mjs
    mv -f "$staged" "$tmp" || { rm -f "$staged"; manual 'cannot stage the Node bundle' sandbox; }
  fi
  # shellcheck disable=SC2015 # Both preparation and the self-check must succeed.
  chmod 700 "$tmp" && self_check "$tmp" >/dev/null || manual 'engine self-check failed' skew
  check_sources "$tmp"
  # shellcheck disable=SC2015 # Both verification and publication must succeed.
  digest_ok "$tmp" && publish_pin || manual 'cannot publish the verified engine' sandbox
}

# The lock is a file created with the shell's own exclusive create: `mkdir` is
# not atomic everywhere (uutils returns success to both of two racing callers).
lock_create() { (set -C; printf '%s\n' "$token" >"$lock") 2>/dev/null; }

# Free a lock nobody renewed for ten minutes: a file, or the empty folder an
# older launcher used. A lock that stays in place is waited on, then ignored.
stale() { [ -n "$(find "$1" -prune -mmin +10 2>/dev/null)" ]; }

lock_takeover() {
  stale "$lock" || return 1
  rm -f "$lock" 2>/dev/null || rmdir "$lock" 2>/dev/null
  # So is a download nobody wrote to for as long: its group was killed.
  sweep=$cache/$version
  [ -z "$pending" ] || sweep=$cache
  find "$sweep" -maxdepth 3 -type f \( -name '.orch.*' -o -name '.verified.*' \) -mmin +10 -exec rm -f {} + 2>/dev/null
  lock_create
}

# Remove the lock only while it still carries this installer's token.
lock_release() {
  owner=
  { read -r owner <"$lock"; } 2>/dev/null || owner=
  [ "$owner" != "$token" ] || rm -f "$lock" || :
}

take_install_lock() {
  lock=$1/.install
  held=false
  tmp=
  suffix=$(mktemp -u XXXXXXXX 2>/dev/null) || suffix=0
  token=$$.$suffix
  trap 'if [ -n "$tmp" ]; then rm -f "$tmp"; fi; if "$held"; then lock_release; fi' EXIT
  trap 'exit 1' HUP INT TERM
  for _attempt in 1 2 3 4; do
    if lock_create || lock_takeover; then held=true; break; fi
    ! "$background" || exit 0  # a second background caller leaves at once
    sleep 1
  done
}

install_pin() {
  "$held" || take_install_lock "$entry"
  # Under the lock, a finished install or a .retry not yet due ends a background one.
  if "$background"; then
    if [ -z "$pending" ]; then
      ! verified && due || exit 0
    elif [ -z "$source_hash" ] && verified; then
      outcome ok
      exit 0
    fi
  fi
  ensure_engine
  # The Node bundle of the same answer serves the calls that cannot use the binary.
  if [ -n "$source_hash" ] && [ "$host" != node-bundle ] && node_26; then
    signed_row node-bundle || manual 'the signed engine answer names no Node bundle'
    safe_cache 2>/dev/null || manual 'choose a private, owned absolute AO_BIN_CACHE_DIR without symlinks' sandbox
    ensure_engine
    signed_row "$host"
  fi
  node_need=
  # shellcheck disable=SC2015 # Either the allocation or write can fail.
  record=$(mktemp "$entry/skill.XXXXXXXX") && printf '%s\n' "${scripts%/*}" >"$record" ||
    manual 'cannot record the requesting skill folder' sandbox
  # Last, so that a failed install keeps the signed engine in use before it.
  if [ -n "$source_hash" ]; then
    # shellcheck disable=SC2015 # Any allocation, write, or publication failure needs the same diagnostic.
    tmp=$(mktemp "$cache/orch.tmp.XXXXXXXX") &&
      printf '%s\n' "$answer" | while read -r row; do printf '%s\n' "${row% *}"; done >"$tmp" &&
      [ ! -d "$cache/identity-$id" ] && mv -f "$tmp" "$cache/identity-$id" || manual 'cannot record the signed engine' sandbox
  fi
  outcome ok
  "$background" || printf 'ok: installed %s\n' "$native"
  exit 0
}

# The engine identity of this folder: SHA-256 of the version in SKILL.md and the
# sorted marker names, one per line, as skillFingerprint in fingerprint.ts.
skill_identity() {
  # Every call of the engine runs this, so only the hash starts a program.
  id=$(
    cd "$skill" 2>/dev/null && [ -r SKILL.md ] || exit 1
    LC_ALL=C  # the order of the glob
    skill_version=
    {
      IFS= read -r line && [ "$line" = --- ] || exit 1
      while IFS= read -r line && [ "$line" != --- ]; do
        case $line in ('  version:'*'"'*'"'*) ;; (*) continue ;; esac
        line=${line#'  version:'}
        line=${line#"${line%%[! ]*}"}
        line=${line%"${line##*[! ]}"}
        case $line in ('"'*'"') ;; (*) continue ;; esac
        line=${line#'"'}
        line=${line%'"'}
        case $line in (''|*[!0-9.]*) ;; (*) skill_version=$line; break ;; esac
      done
    } <SKILL.md
    [ -n "$skill_version" ] || exit 1
    {
      printf '%s\n' "$skill_version"
      [ -h engine-changes ] || for file in engine-changes/*; do
        name=${file#*/}
        # On macOS, bash 3.2 ends this substitution at an unpaired parenthesis.
        case $name in (*[!0-9a-f]*) continue ;; esac
        [ "${#name}" -ge 12 ] && [ "${#name}" -le 64 ] || continue
        [ -f "$file" ] && [ ! -h "$file" ] && [ ! -s "$file" ] || continue
        printf '%s\n' "$name"
      done
    } | if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi
  ) && id=${id%% *} && [ "${#id}" = 64 ]
}

# Set answer from the record of this folder, which holds no sizes.
read_record() {
  # shellcheck disable=SC3067 # Supported launcher shells implement test -O.
  { [ -n "$id" ] || skill_identity; } && [ -f "$cache/identity-$id" ] && [ ! -h "$cache/identity-$id" ] &&
    [ -O "$cache/identity-$id" ] || return 1
  answer=
  while read -r row; do answer="$answer$row
"; done <"$cache/identity-$id"
}

# Select the row of target $1 in $answer: <version> <target> <sha256> <source_hash>,
# and <bytes> in the answer of an install.
signed_row() {
  while read -r version target sha source_hash bytes; do
    [ "$target" = "$1" ] || continue
    case $version in ''|.|..|*[!0-9.]*) return 1 ;; esac
    case $sha$source_hash in *[!a-f0-9]*) return 1 ;; esac
    [ "${#sha}:${#source_hash}" = 64:64 ] || return 1
    case $install:$bytes in false:|true:[1-9]*) ;; *) return 1 ;; esac
    case $bytes in *[!0-9]*|??????????*) return 1 ;; esac
    entry=$cache/$version/$target-${sha%"${sha#????????????}"}
    native=$entry/orch
    [ "$target" != node-bundle ] || native=$native.mjs
    marker=$native.verified
    return 0
  done <<EOF
$answer
EOF
  return 1
}

# Ask engine-resolver.mjs (built from fingerprint.ts) for the signed engine of this
# folder: 0 sets answer, 3 means that there is no answer, 4 that the network gave
# none, 5 that Node is unavailable or too old, any other status that the answer was rejected.
resolve_rows() {
  skill_identity || return 3
  resolver=$scripts/engine-resolver.mjs
  [ -f "$resolver" ] || return 3
  if ! node_at_least 18; then
    [ -n "$node_ver" ] || node_ver=none
    node_need=
    return 5
  fi
  answered=0
  ask_resolver || answered=$?
  # One short retry for a network blip, only where someone waits for the install.
  if [ "$answered" = 4 ] && ! "$background" && ! legacy_pin && ! cached_signed; then
    sleep 2
    answered=0
    ask_resolver || answered=$?
  fi
  return "$answered"
}

# Whether the record of this folder names a verified engine already here.
cached_signed() (
  # shellcheck disable=SC2030 # Only this subshell reads rows without sizes.
  install=false
  read_record && signed_row "$host" && verified 2>/dev/null
)

# Sets answer from the rows of a success, or why from the first line of a failure.
ask_resolver() {
  why=
  said=$("$node_bin" "$resolver" "$skill" "$id" </dev/null 2>&1) || {
    status=$?
    case $said in
      *'orch: engine fingerprint: '*)
        why=${said#*'orch: engine fingerprint: '}
        why=${why%%'
'*} ;;
    esac
    return "$status"
  }
  answer=$(printf '%s\n' "$said" | grep '^[0-9]') || answer=
}

no_build() {
  printf 'orch: no engine build for %s %s. Using Python.\n' "$os" "$arch" >&2
  exit 0
}

run_signed_cached() {
  # Use a subshell for the lookup so a miss preserves the legacy pin.
  cached=$(read_record && signed_row "$host" && verified 2>/dev/null && printf '%s\n' "$native") || {
    # A binary that is there but fails verification is not the same as none.
    if (read_record && signed_row "$host" && { [ -e "$native" ] || [ -h "$native" ]; }) 2>/dev/null; then
      signed_bad=true
    fi
    return 1
  }
  run_native "$cached" "$@"
}

# Whether $version and $sha of an engine.txt row are well formed.
valid_pin() {
  case $version in ''|.|..|*[!0-9.]*) return 1 ;; esac
  case $sha in *[!a-f0-9]*) return 1 ;; esac
  [ "${#sha}" = 64 ]
}

# Whether an install without a signed answer may use an engine.txt beside the
# launcher: its first row for this host must be usable, as main requires.
legacy_pin() {
  [ "${AO_ENGINE_FINGERPRINT:-}" != require ] && [ "$host" != node-bundle ] && [ -r "$scripts/engine.txt" ] || return 1
  (
    while read -r version target sha; do
      [ "$target" != "$host" ] || { valid_pin; exit; }
    done <"$scripts/engine.txt"
    exit 1
  )
}

# Normal calls only read the signed record. On a miss the detached installer
# resolves it under the same identity lock that the waiter observes.
signed_engine() {
  # shellcheck disable=SC2031 # cached_signed changes only its own copy.
  if [ "$install" = false ]; then
    skill_identity || { id=; return 0; }
    run_signed_cached "$@"
    pending=$cache/signed/$id
    return 0
  fi
  if "$background" && skill_identity; then
    pending=$cache/signed/$id
    safe_install_cache 2>/dev/null || manual 'choose a private, owned absolute AO_BIN_CACHE_DIR without symlinks'
    take_install_lock "$pending"
    due || exit 0
    if (install=false; read_record && signed_row "$host" && verified) 2>/dev/null; then
      outcome ok
      exit 0
    fi
  fi
  resolved=0
  resolve_rows || resolved=$?
  if [ "$resolved" = 5 ]; then
    if (install=false; read_record && signed_row "$host" && verified) 2>/dev/null; then
      printf 'ok: the signed engine is already installed\n'
      exit 0
    fi
    if legacy_pin; then
      printf 'orch: %s (found: %s); using engine.txt\n' "$node_reason" "$node_ver" >&2
      return 0
    fi
    manual "$node_reason: Node 18+ is required to verify the signed engine on first install (found: $node_ver); install Node 18+ or set AO_NODE=/path/to/node" "$node_reason"
  fi
  if [ "$resolved" = 4 ]; then
    # The identity names one engine for good, so a verified record needs no new answer.
    if (install=false; read_record && signed_row "$host" && verified) 2>/dev/null; then
      pending=$cache/signed/$id
      outcome ok
      printf 'ok: the signed engine is already installed; the network gave no answer\n'
      exit 0
    fi
    legacy_pin || unsigned offline "cannot reach GitHub to verify the signed engine (${why:-no detail from the resolver})" \
      "check network access and run sh \"$scripts/orch\" install (once cached, orch runs offline)"
    printf 'orch: the network gave no signed engine; using engine.txt\n' >&2
    return 0
  fi
  if [ "$resolved" = 3 ]; then
    legacy_pin || unsigned not_published "no signed engine is published yet for this skill copy (version $(skill_version), fingerprint $(short_id))" \
      "wait a few minutes for engine publication to finish and run sh \"$scripts/orch\" install, or run npx skills update agent-orchestration to fetch a published copy"
    printf 'orch: no signed engine for this skill folder; using engine.txt\n' >&2
    return 0
  fi
  # shellcheck disable=SC2015 # Either a failed lookup or an invalid row requires the same diagnostic.
  [ "$resolved" = 0 ] && signed_row "$host" || rejected
  pending=$cache/signed/$id
  safe_cache 2>/dev/null || manual "${problem:-choose a private, owned absolute AO_BIN_CACHE_DIR without symlinks}"
  install_pin
}

# Commands the engine answers for everyone; delete one here to give it back to Python.
RELEASED='check item log snapshot select'
# Commands only the engine has: never handed to Python.
ENGINE_ONLY='discover review-pack worktrees queue-watch'
# Transports that require Node 26+ until native server support lands (NS-1..NS-3).
# While orch.py exists and AO_ALLOW_PYTHON!=0, python rollback and no-Node-26 hosts keep using Python.
NODE_ONLY='daemon mcp pipe --rpc --rpc-worker'

node_only_checkout_cli() {
  checkout_cli=
  case $skill in
    /*/*/*)
      _repo=${skill%/*}
      _repo=${_repo%/*}
      [ -f "$_repo/engine/src/cli.ts" ] && checkout_cli=$_repo/engine/src/cli.ts ;;
  esac
}

node_only_dispatch() {
  _cmd=$1
  case ${AO_ENGINE:-} in
    ''|ts|hybrid) ;;
    python)
      if [ "${AO_ALLOW_PYTHON:-}" != 0 ] && has_python; then
        python_cli "$@"
      fi
      if [ "${AO_ALLOW_PYTHON:-}" = 0 ]; then
        printf 'error: %s cannot run on Python while AO_ALLOW_PYTHON=0\naction: unset AO_ALLOW_PYTHON for Python rollback, or unset AO_ENGINE (or set AO_ENGINE=ts or hybrid) with Node 26+\n' "$_cmd" >&2
      else
        printf 'error: %s is pinned to Python, but python3 or orch.py is unavailable\naction: install python3, or unset AO_ENGINE (or set AO_ENGINE=ts or hybrid) with Node 26+\n' "$_cmd" >&2
      fi
      exit 1 ;;
    *)
      printf 'error: unknown AO_ENGINE=%s\naction: set AO_ENGINE to ts, hybrid, or python, or unset it\n' "$AO_ENGINE" >&2
      exit 1 ;;
  esac
  if [ -z "${AO_ENGINE:-}" ] && python_pinned; then
    if [ "${AO_ALLOW_PYTHON:-}" != 0 ] && has_python; then
      python_cli "$@"
    fi
    if [ "${AO_ALLOW_PYTHON:-}" = 0 ]; then
      printf 'error: %s is pinned to Python in assets.yaml, but AO_ALLOW_PYTHON=0\naction: unset AO_ALLOW_PYTHON for Python rollback, or remove engine: python from assets.yaml with Node 26+\n' "$_cmd" >&2
    else
      printf 'error: %s is pinned to Python in assets.yaml, but python3 or orch.py is unavailable\naction: install python3, or remove engine: python from assets.yaml with Node 26+\n' "$_cmd" >&2
    fi
    exit 1
  fi
  node_only_checkout_cli
  _has_entry=false
  if has_bundle; then
    _has_entry=true
  elif [ -n "$checkout_cli" ]; then
    bundle=$checkout_cli
    _has_entry=true
  fi
  if "$_has_entry" && node_26; then
    unset _AO_RELEASED
    run_node_exec node_only "$@"
  fi
  # --rpc also has a native engine, and Python serves it from bridge.py, not orch.py: the usual
  # dispatch reaches both, with or without Python.
  if [ "$_cmd" = --rpc ]; then bundle=; return 0; fi
  if [ "${AO_ALLOW_PYTHON:-}" != 0 ] && has_python; then
    python_cli "$@"
  fi
  if ! "$_has_entry"; then
    printf 'error: %s requires Node 26+ and the Node bundle (not found)\naction: install Node 26+ (or set AO_NODE=/path/to/node) and run sh "%s/orch" install; CLI commands run natively without Node\n' "$_cmd" "$scripts" >&2
  else
    printf 'error: %s requires Node 26+ (found: %s)\naction: install Node 26+ or set AO_NODE=/path/to/node; CLI commands run natively without Node\n' "$_cmd" "${node_ver:-none}" >&2
  fi
  exit 1
}

engine_only_fail() {
  if [ "$engine_command" = worktrees ]; then
    case $1 in
      pin)
        cause='disabled by python pin'
        action='remove the python pin'
        if [ -n "${what:-}" ]; then cause="cannot read $what"; action=$edit; fi ;;
      disabled) cause='no native engine or Node 26 bundle can run it here'
        action='unset AO_NATIVE and enable the native engine or install the Node 26 bundle' ;;
      miss)
        if [ "${bg_started:-false}" = true ]; then cause='installing in background'; else cause='not installed'; fi
        action="run sh \"$scripts/orch\" install" ;;
      marker) cause='invalid engine marker'
        action="run sh \"$scripts/orch\" install" ;;
      require) cause='AO_NATIVE=require needs a verified engine'
        action="unset AO_NATIVE or run sh \"$scripts/orch\" install" ;;
    esac
    if "${signed_bad:-false}"; then
      case $1 in miss|require) cause='invalid engine marker' action="run sh \"$scripts/orch\" install" ;; esac
    fi
    printf 'note: worktrees requires the TypeScript engine (%s); 0 worktrees were deleted\naction: %s and rerun\n' "$cause" "$action" >&2
    exit 1
  fi
  if [ "$engine_command" = review-pack ] || [ "$engine_command" = queue-watch ]; then
    case $1 in
      pin)
        action='remove the python pin'
        if [ -n "${what:-}" ]; then action=$edit; fi ;;
      disabled) action='enable the native engine or install the Node 26 bundle' ;;
      miss) action="run sh \"$scripts/orch\" install" ;;
    esac
    printf 'note: %s requires the TypeScript engine\naction: %s and rerun\n' "$engine_command" "$action" >&2
    exit 1
  fi
  case $1 in
    pin)
      if [ -n "${what:-}" ]; then
        printf 'note: discover requires the TypeScript engine (cannot read %s)\naction: %s and rerun, or pass --available @<discovery.json> (or full provider:model pairs) to select\n' "$what" "$edit" >&2
      else
        printf 'note: discover requires the TypeScript engine (disabled by python pin)\naction: pass --available @<discovery.json> (or full provider:model pairs) to select while pinned to Python, or remove the python pin\n' >&2
      fi ;;
    disabled) printf 'note: discover requires the native engine or Node 26 bundle (disabled by AO_NATIVE=0)\naction: pass --available @<discovery.json> (or full provider:model pairs) to select, or unset AO_NATIVE\n' >&2 ;;
    miss)
      if [ "${bg_started:-false}" = true ]; then note='installing in background'; else note='not installed'; fi
      printf 'note: discover requires the TypeScript engine (%s)\naction: pass --available @<discovery.json> (or full provider:model pairs) to select until installed, or run sh "%s/orch" install\n' "$note" "$scripts" >&2 ;;
  esac
  exit 1
}

engine_miss() {
  if "$engine_only"; then
    try_node_miss "$@" || :
    background "${1:-}"
    engine_only_fail miss
  elif has_python; then
    background "${1:-}"
  else
    try_node_miss "$@" || wait_install "$@"
  fi
}

skill_main() {
  if [ "${1:-}" = discover ] && [ "${2:-}" = --hook ]; then
    export AO_ENGINE_INSTALL=off
    (skill_dispatch "$@") >/dev/null 2>&1 || :
    exit 0
  fi
  if [ "${1:-}:${2:-}" = install:--background ]; then
    skill_dispatch "$@" >/dev/null 2>&1
  else
    skill_dispatch "$@"
  fi
}

skill_dispatch() {
  # exec keeps $$: orch.py is this process or the engine's child, never asked to hand off again.
  export AO_SKILL_DIR="${scripts%/*}" AO_PYTHON_CLI="$scripts/orch.py" _AO_LAUNCHER_PID=$$
  unset _AO_NODE_REASON
  held=false
  background=false
  probe=false
  node_need=
  engine_only=false
  bg_started=false
  signed_bad=false
  skill=${scripts%/*}
  install=false
  bundle=
  id='' source_hash='' bytes='' pending='' entry='' native='' target=''
  if [ -n "${1:-}" ] && [ -n "$NODE_ONLY" ]; then
    case $1 in *' '*) ;; *) case " $NODE_ONLY " in *" $1 "*) node_only_dispatch "$@" ;; esac ;; esac
  fi
  if [ -n "${1:-}" ] && [ -n "$ENGINE_ONLY" ]; then
    case $1 in *' '*) ;; *) case " $ENGINE_ONLY " in *" $1 "*) engine_only=true ;; esac ;; esac
  fi
  if "$engine_only"; then
    unset _AO_RELEASED
    engine_command=$1
    # An always-on process: gh reads its own login, so no token may stay in its environment.
    [ "$1" != queue-watch ] || unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN
    edit=
    what=
    if [ "${AO_ENGINE:-}" = python ] || python_pinned; then engine_only_fail pin; fi
  fi
  # shellcheck disable=SC2154 # The entry point supplies platform.
  arch=${platform#* }
  host=
  case "$os-$arch" in
    Linux-x86_64) host=linux-x64-musl ;;
    Linux-aarch64|Linux-arm64) host=linux-arm64-musl ;;
    Darwin-arm64) host=darwin-arm64 ;;
    *)
      if [ "${1:-}" = install ]; then
        if signed_on && node_26; then host=node-bundle; fi
        if [ -z "$host" ]; then
          [ "${AO_ENGINE_FINGERPRINT:-}" != require ] || manual "no engine build for $os $arch"
          no_build
        fi
      else
        if "$engine_only"; then
          [ "${AO_NATIVE:-}:$engine_command" != require:worktrees ] || engine_only_fail require
          [ "${AO_NATIVE:-}" != require ] || manual 'AO_NATIVE=require needs a verified engine'
          if node_ok; then
            [ "${AO_NATIVE:-}" != 0 ] || run_node_exec disabled "$@"
            run_node_exec unsupported "$@"
          fi
          engine_only_fail disabled
        fi
        unset _AO_RELEASED
        if [ -z "${AO_ENGINE:-}" ] && [ -n "${1:-}" ] && [ -n "$RELEASED" ] && [ "${AO_NATIVE:-}" != 0 ]; then
          case $1 in *' '*) ;; *) case " $RELEASED " in *" $1 "*) export _AO_RELEASED=1 ;; esac ;; esac
        fi
        case ${AO_ENGINE:-${_AO_RELEASED:-python}}:${AO_NATIVE:-} in
          ts:0) if node_ok; then run_node_exec disabled "$@"; fi ;;
          python:*|*:0|*:require) ;;
          *) if ! has_python && has_bundle && ! python_pinned && node_ok; then run_node_exec unsupported "$@"; fi ;;
        esac
        [ -z "${AO_ENGINE:-}" ] ||
          printf 'orch: no engine build for %s %s. Using Python.\n' "$os" "$arch" >&2
        python_cli "$@"
      fi ;;
  esac
  required=false
  if [ "${1:-}" = install ]; then
    install=true
    [ "${2:-}" != --background ] || background=true
    umask 077
    [ -z "${AO_OFFLINE:-}" ] || manual 'unset AO_OFFLINE to download'
    command -v curl >/dev/null || command -v wget >/dev/null || manual 'install curl or wget'
  else
    unset _AO_RELEASED
    if "$engine_only" && [ "${AO_NATIVE:-}" = 0 ]; then
      node_ok && run_node_exec disabled "$@"
      engine_only_fail disabled
    fi
    "$engine_only" || if [ -z "${AO_ENGINE:-}" ] && [ -n "${1:-}" ] && [ -n "$RELEASED" ] && [ "${AO_NATIVE:-}" != 0 ]; then
      case $1 in *' '*) ;; *) case " $RELEASED " in *" $1 "*) export _AO_RELEASED=1 ;; esac ;; esac
    fi
    "$engine_only" || case ${AO_ENGINE:-${_AO_RELEASED:-python}}:${AO_NATIVE:-} in
      ts:0)
        if node_ok; then run_node_exec disabled "$@"; fi
        python_cli "$@" ;;
      python:*|*:0) python_cli "$@" ;;
    esac
    if [ "${AO_NATIVE:-}" = require ]; then unset AO_NATIVE; required=true; fi
    if [ -n "${AO_BIN_PATH:-}" ]; then
      case $AO_BIN_PATH in -*) ;; */*) usable "$AO_BIN_PATH" && run_native "$AO_BIN_PATH" "$@" ;; esac
    fi
  fi
  problem=
  if signed_on; then signed_engine "$@"; fi
  had_pin=false
  if [ "${AO_ENGINE_FINGERPRINT:-}" != require ] && [ -r "$scripts/engine.txt" ]; then
    while read -r version target sha <&3; do
      [ "$target" = "$host" ] || continue
      valid_pin || break
      had_pin=true
      entry=$cache/$version/$target-${sha%"${sha#????????????}"}
      native=$entry/orch
      marker=$native.verified
      if [ "$install" = true ]; then
        safe_cache 2>/dev/null || manual "${problem:-choose a private, owned absolute AO_BIN_CACHE_DIR without symlinks}"
        install_pin
      fi
      verified 2>/dev/null && run_native "$native" "$@" 3<&-
      if [ -e "$native" ] || [ -h "$native" ]; then
        if [ "$required" = true ]; then
          [ "${engine_command:-}" != worktrees ] || engine_only_fail marker
          manual 'invalid engine marker'
        fi
        if "$engine_only"; then
          node_ok && run_node_exec blocked "$@" 3<&-
          [ "$engine_command" != worktrees ] || engine_only_fail marker
          manual 'invalid engine marker'
        fi
        if ! has_python; then
          if has_bundle && ! python_pinned && node_ok; then run_node_exec blocked "$@" 3<&-; fi
          manual 'invalid engine marker'
        fi
        printf 'action: run sh "%s/orch" install to repair the engine cache\n' "$scripts" >&2
      elif [ "$required" = false ]; then
        engine_miss "$@" 3<&-
      fi
      break
    done 3<"$scripts/engine.txt"
  fi
  [ "$install" = false ] || manual 'no engine for this host; unset AO_ENGINE_FINGERPRINT to install the signed engine'
  if [ -n "$pending" ] && ! "$had_pin" && ! "$required"; then engine_miss "$@"; fi
  [ "$required:${engine_command:-}" != true:worktrees ] || engine_only_fail require
  [ "$required" = false ] || manual 'AO_NATIVE=require needs a verified engine'
  if "$engine_only"; then
    node_ok && run_node_exec absent "$@"
    engine_only_fail miss
  fi
  if ! has_python && has_bundle && ! python_pinned && node_ok; then
    run_node_exec absent "$@"
  fi
  python_cli "$@"
}
