"""Model identity for review evidence and reviewer selection."""

import re


def _norm(value):
    return re.sub(r"[^a-z0-9]+", "-", str(value).lower()).strip("-")


def _spelling(model_id):
    return model_id.lower().replace(".", "-")


def _identity_spelling(model_id):
    return re.sub(r"[._]", "-", model_id.lower())


def _aliases(model):
    aliases = model.get("aliases")
    if not isinstance(aliases, list):
        return ()
    return tuple(alias for alias in aliases if isinstance(alias, str) and alias)


def _namespaces(model):
    return {
        value.strip().lower()
        for field in ("provider", "family")
        if isinstance(value := model.get(field), str) and value.strip()
    }


def _identity_spellings(model):
    return {_identity_spelling(model["id"]), *(_identity_spelling(alias) for alias in _aliases(model))}


def _namespaced_match(source, target):
    namespaces = _namespaces(target)
    if not namespaces:
        return False
    target_spellings = _identity_spellings(target)
    for raw in (source["id"], *_aliases(source)):
        parts = re.split(r"[:/]", raw.strip().lower(), maxsplit=1)
        if len(parts) == 2 and parts[0] in namespaces and _identity_spelling(parts[1]) in target_spellings:
            return True
    return False


def same_model(left, right):
    if not isinstance(left, dict) or not isinstance(right, dict):
        return False
    if not isinstance(left.get("id"), str) or not left["id"] or not isinstance(right.get("id"), str) or not right["id"]:
        return False
    return (not _identity_spellings(left).isdisjoint(_identity_spellings(right))
            or _namespaced_match(left, right)
            or _namespaced_match(right, left))


def _match_rank(model, name):
    model_id = model["id"].lower()
    if name == model_id:
        return 0
    if any(name == alias.lower() for alias in _aliases(model)):
        return 1
    if _spelling(name) == _spelling(model_id):
        return 2
    return None


def resolve_review_model(catalog, value, *, accept_norm=False):
    if not isinstance(value, str):
        return None
    name = value.strip().lower()
    if not name:
        return None
    namespaced = re.split(r"[:/]", name, maxsplit=1)
    matches = {}
    models = (catalog or {}).get("models") or ()
    for model in models:
        if not isinstance(model, dict) or not isinstance(model.get("id"), str) or not model["id"]:
            continue
        rank = _match_rank(model, name)
        if rank is None and len(namespaced) == 2 and namespaced[0]:
            prefix, model_name = namespaced
            if prefix in _namespaces(model):
                if (inner_rank := _match_rank(model, model_name)) is not None:
                    rank = 3 + inner_rank
        if rank is not None:
            matches.setdefault(rank, []).append(model)
    if matches:
        best_rank = min(matches)
        best = matches[best_rank]
        if accept_norm and best_rank >= 2:
            norm_matches = [
                model for model in models
                if isinstance(model, dict) and isinstance(model.get("id"), str) and model["id"]
                and _norm(model["id"]) == name
            ]
            if len(norm_matches) > 1:
                return None
        return best[0] if len(best) == 1 else None
    if accept_norm:
        norm_matches = [
            model for model in models
            if isinstance(model, dict) and isinstance(model.get("id"), str) and model["id"]
            and _norm(model["id"]) == name
        ]
        if len(norm_matches) == 1:
            return norm_matches[0]
    return None


def receipt_model(core, catalog, row):
    name = row.get("model")
    model = resolve_review_model(catalog, name, accept_norm=True)
    if model is None and row.get("event") == "implementation" and isinstance(name, str):
        model = core.resolve_implementer(catalog, name)
    family = core.review_family(model)
    if (model and family and family == row.get("family") and isinstance(row.get("provider"), str)
            and core.POOL_ID.fullmatch(row["provider"]) and isinstance(row.get("effort"), str)
            and core._parse_pme(f"{row['provider']}:{name}@{row['effort']}")):
        return model
    return None


def bound_reviewer(core, a, assets_path, bound):
    reviewer = bound.get("effective") or bound["rung"]
    if parsed := core._parse_pme(reviewer, allow_slash=True):
        catalog = core.load_catalog_with_local(core._opt_str(a, "catalog") or core.DEF_CATALOG, assets_path)
        resolve = core._catalog_model_resolver(catalog)
        pool = core._provider_config(core._assets_at(assets_path), parsed[0])
        model, _, _ = core._resolve_offer_model(resolve, parsed[1], pool)
        if model:
            return f"{parsed[0]}:{model['id']}@{parsed[2]}"
    return reviewer
