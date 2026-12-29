// Generated from engine/src/installer/fingerprint.ts by `node tooling/build-resolver-bundle.ts` in engine/. Do not edit.
import { X509Certificate, createHash, createPublicKey, verify } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

// src/parity/regex.ts
const word = "\\p{L}\\p{N}_";
const classes = /* @__PURE__ */ new Map([
	["w", word],
	["d", "\\p{Nd}"],
	["s", "\\p{White_Space}\\x1c-\\x1f"]
]);
function escapePattern(escape, inClass) {
	const members = classes.get(escape.toLowerCase());
	if (members !== void 0) {
		if (inClass && escape === escape.toUpperCase()) throw new SyntaxError("Rewrite complemented Python escapes inside character classes");
		return inClass ? members : `[${escape === escape.toUpperCase() ? "^" : ""}${members}]`;
	} else if (escape === "Z" || escape === "z") {
		if (inClass) throw new SyntaxError("End anchor inside character class");
		return "(?![\\s\\S])";
	} else if (escape === "A") {
		if (inClass) throw new SyntaxError("Start anchor inside character class");
		return "^";
	} else if (!inClass && (escape === "b" || escape === "B")) {
		const boundary = `(?:(?<=[${word}])(?![${word}])|(?<![${word}])(?=[${word}]))`;
		return escape === "b" ? boundary : `(?!${boundary})`;
	} else if (escape === "a") return "\\x07";
	else if (escape !== "" && (!inClass || escape !== "-") && " -/#&~,=:!%<>@;'\"".includes(escape)) return escape;
	else return `\\${escape}`;
}
function pythonRegex(source, flags = "") {
	if (flags.split("").some((flag) => !"imsug".includes(flag)) || new Set(flags).size !== flags.length) throw new SyntaxError("Expected only Python i, m, s or Unicode u flags, or g");
	let pattern = "";
	let inClass = false;
	let firstMember = -1;
	const special = (index, char) => {
		if (!inClass && source.startsWith("(?P<", index)) return {
			pattern: "(?<",
			index: index + 3
		};
		else if (!inClass && source.startsWith("(?P=", index)) {
			const end = source.indexOf(")", index + 4);
			if (end < 0) throw new SyntaxError("Unclosed Python named backreference");
			return {
				pattern: `\\k<${source.slice(index + 4, end)}>`,
				index: end
			};
		} else if (!inClass && (source.startsWith("(?(", index) || source.startsWith("(?#", index))) throw new SyntaxError("Rewrite unsupported Python regex construct before compiling");
		else if (!inClass && char === "$") return {
			pattern: flags.includes("m") ? "(?=\\n|(?![\\s\\S]))" : "(?=\\n?(?![\\s\\S]))",
			index
		};
		else if (!inClass && char === "^" && flags.includes("m")) return {
			pattern: "(?:^|(?<=\\n))",
			index
		};
		else if (!inClass && char === "." && !flags.includes("s")) return {
			pattern: "[^\\n]",
			index
		};
	};
	for (let index = 0; index < source.length; index++) {
		const char = source[index];
		const result = char !== "\\" && !inClass ? special(index, char) : void 0;
		if (char === "\\") pattern += escapePattern(source[++index] ?? "", inClass);
		else if (result) {
			pattern += result.pattern;
			index = result.index;
		} else {
			if (char === "[" && !inClass) {
				inClass = true;
				firstMember = index + (source[index + 1] === "^" ? 2 : 1);
			} else if (char === "]" && inClass) {
				if (index === firstMember) {
					pattern += "\\]";
					continue;
				}
				inClass = false;
			}
			pattern += char;
		}
	}
	return new RegExp(pattern, flags.replaceAll("m", "").replaceAll("u", "") + "u");
}

// src/installer/files.ts
const messageOf = (error) => error instanceof Error ? error.message : String(error);

// src/installer/fields.ts
const LINUX = [
	"linux-x64-gnu",
	"linux-x64-musl",
	"linux-arm64-gnu",
	"linux-arm64-musl"
];
const TARGETS = [...LINUX, "darwin-arm64"];
var InstallError = class extends Error {
	reason;
	constructor(reason, message) {
		super(message);
		this.reason = reason;
	}
};
const NUMBER = "(?:0|[1-9][0-9]{0,8})";
const PRERELEASE = "(?:-[0-9A-Za-z]{1,16}(?:\\.[0-9A-Za-z]{1,16}){0,2})?";
const VERSION = pythonRegex(`\\A${NUMBER}\\.${NUMBER}\\.${NUMBER}${PRERELEASE}\\Z`);
const SHA256 = pythonRegex("\\A[0-9a-f]{64}\\Z");
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const isVersion = (value) => matches(value, VERSION);

// src/installer/manifest.ts
const GIT_TREE = pythonRegex("\\A(?:[0-9a-f]{40}|[0-9a-f]{64})\\Z");
const PROVENANCE = pythonRegex("\\A[!-~]{1,512}\\Z");
const TRAILING_SLASHES = pythonRegex("/+\\Z");
const MAX_BYTES = 268435456;
function invalid(field) {
	throw new InstallError("error", `Invalid manifest field: ${field}`);
}
function record(value, field) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(field);
	return value;
}
function text(value, field, pattern) {
	return matches(value, pattern) ? value : invalid(field);
}
function parseAsset(value, field) {
	const { url, sha256, bytes } = record(value, field);
	if (typeof url !== "string") return invalid(`${field}.url`);
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return invalid(`${field}.url`);
	}
	if (parsed.protocol !== "https:" || parsed.username + parsed.password !== "") return invalid(`${field}.url`);
	if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_BYTES) return invalid(`${field}.bytes`);
	return {
		url: parsed.href,
		sha256: text(sha256, `${field}.sha256`, SHA256),
		bytes
	};
}
function parseAssets(value) {
	const assets = /* @__PURE__ */ new Map();
	for (const [target, asset] of Object.entries(record(value, "assets"))) {
		if (!TARGETS.includes(target)) return invalid(`assets.${target}`);
		assets.set(target, parseAsset(asset, `assets.${target}`));
	}
	return assets;
}
function parseContentManifest(value, downloads) {
	const raw = record(value, "document");
	if (raw.schema !== 2) return invalid("schema");
	const sourceHash = text(raw.source_hash, "source_hash", SHA256);
	const tag = `engine-src-${sourceHash}`;
	if (raw.release_tag !== tag) return invalid("release_tag");
	const assets = parseAssets(raw.assets);
	for (const target of TARGETS) {
		const asset = assets.get(target);
		if (asset === void 0) return invalid(`assets.${target}`);
		if (asset.url !== `${downloads}/${tag}/agent-orchestration-${target}`) return invalid(`assets.${target}.url`);
	}
	const node = parseAsset(raw.node, "node");
	if (node.url !== `${downloads}/${tag}/agent-orchestration-node.mjs`) return invalid("node.url");
	return {
		sourceHash,
		assets,
		node
	};
}

// src/installer/sigstore-anchors.ts
const TRUST = {
	signer: "https://github.com/swarm-ax/agent-orchestration/.github/workflows/engine-publish.yml@refs/heads/main",
	root: "MIIB9zCCAXygAwIBAgIUALZNAPFdxHPwjeDloDwyYChAO/4wCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMTEwMDcxMzU2NTlaFw0zMTEwMDUxMzU2NThaMCoxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjERMA8GA1UEAxMIc2lnc3RvcmUwdjAQBgcqhkjOPQIBBgUrgQQAIgNiAAT7XeFT4rb3PQGwS4IajtLk3/OlnpgangaBclYpsYBr5i+4ynB07ceb3LP0OIOZdxexX69c5iVuyJRQ+Hz05yi+UF3uBWAlHpiS5sh0+H2GHE7SXrk1EC5m1Tr19L9gg92jYzBhMA4GA1UdDwEB/wQEAwIBBjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBRYwB5fkUWlZql6zJChkyLQKsXF+jAfBgNVHSMEGDAWgBRYwB5fkUWlZql6zJChkyLQKsXF+jAKBggqhkjOPQQDAwNpADBmAjEAj1nHeXZp+13NWBNa+EDsDP8G1WWg1tCMWP/WHPqpaVo0jhsweNFZgSs0eE7wYI4qAjEA2WB9ot98sIkoF3vZYdd3/VtWB5b9TNMea7Ix/stJ5TfcLLeABLE4BNJOsQ4vnBHJ",
	intermediate: "MIICGjCCAaGgAwIBAgIUALnViVfnU0brJasmRkHrn/UnfaQwCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMjA0MTMyMDA2MTVaFw0zMTEwMDUxMzU2NThaMDcxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjEeMBwGA1UEAxMVc2lnc3RvcmUtaW50ZXJtZWRpYXRlMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE8RVS/ysH+NOvuDZyPIZtilgUF9NlarYpAd9HP1vBBH1U5CV77LSS7s0ZiH4nE7Hv7ptS6LvvR/STk798LVgMzLlJ4HeIfF3tHSaexLcYpSASr1kS0N/RgBJz/9jWCiXno3sweTAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYBBQUHAwMwEgYDVR0TAQH/BAgwBgEB/wIBADAdBgNVHQ4EFgQU39Ppz1YkEZb5qNjpKFWixi4YZD8wHwYDVR0jBBgwFoAUWMAeX5FFpWapesyQoZMi0CrFxfowCgYIKoZIzj0EAwMDZwAwZAIwPCsQK4DYiZYDPIaDi5HFKnfxXx6ASSVmERfsynYBiX2X6SJRnZU84/9DZdnFvvxmAjBOt6QpBlc4J/0DxvkTCqpclvziL6BCCPnjdlIB3Pu3BxsPmygUY7Ii2zbdCdliiow=",
	logKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2G2Y+2tabdTV5BcGiBIx0a9fAFwrkBbmLSGtks4L3qX6yYY0zufBnhC8Ur/iy55GhWP/9A/bY2LhC30M9+RYtw=="
};

// src/installer/sigstore.ts
const PAYLOAD_TYPE = "application/vnd.in-toto+json";
const LOG_NAME = "rekor.sigstore.dev";
const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const CODE_SIGNING = "1.3.6.1.5.5.7.3.3";
const FULCIO = "2b0601040183bf3001";
const ECDSA_SHA384 = "06082a8648ce3d040303";
const KEY_USAGE = "551d0f";
const BASIC_CONSTRAINTS = "551d13";
const UNDERSTOOD = /* @__PURE__ */ new Set([
	KEY_USAGE,
	"551d11",
	BASIC_CONSTRAINTS,
	"551d25"
]);
const BAD_DER = "A certificate is not strict DER";
function at(value, ...path) {
	let found = value;
	for (const key of path) {
		if (typeof found !== "object" || found === null || !Object.hasOwn(found, key)) return void 0;
		found = found[key];
	}
	return found;
}
const list = (value) => Array.isArray(value) ? value : [];
function need(ok, problem) {
	if (!ok) throw new InstallError("provenance", problem);
}
const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
function base64(value, name) {
	const bytes = Buffer.from(typeof value === "string" ? value : "", "base64");
	need(bytes.length > 0 && bytes.toString("base64") === value, `${name} is not base64`);
	return bytes;
}
function integer(value, name) {
	const number = Number(value);
	need(Number.isSafeInteger(number) && number >= 0 && String(number) === value, `${name} is not a whole number`);
	return number;
}
function derValues(bytes) {
	const values = [];
	let next = 0;
	while (next < bytes.length) {
		need(next + 2 <= bytes.length, BAD_DER);
		const tag = bytes.readUInt8(next);
		let size = bytes.readUInt8(next + 1);
		let start = next + 2;
		if (size >= 128) {
			const octets = size - 128;
			need(octets >= 1 && octets <= 3 && start + octets <= bytes.length, BAD_DER);
			size = bytes.readUIntBE(start, octets);
			start += octets;
			need(size >= Math.max(128, 256 ** (octets - 1)), BAD_DER);
		}
		next = start + size;
		need(next <= bytes.length, BAD_DER);
		values.push({
			tag,
			body: bytes.subarray(start, next)
		});
	}
	return values;
}
function onlyValue(bytes, tag) {
	const [value, ...rest] = derValues(bytes);
	need(value?.tag === tag && rest.length === 0, BAD_DER);
	return value.body;
}
function extensionsOf(certificate, name) {
	const [tbs, algorithm] = derValues(onlyValue(certificate, 48));
	const parts = derValues(tbs?.body ?? Buffer.alloc(0));
	const wrapper = parts.find(({ tag }) => tag === 163);
	need(wrapper !== void 0, `${name} has no extensions`);
	need([algorithm, parts[2]].map((part) => part?.body.toString("hex")).every((algorithmId) => algorithmId === ECDSA_SHA384), `${name} is not signed with ecdsa-with-SHA384`);
	const found = /* @__PURE__ */ new Map();
	for (const { tag, body } of derValues(onlyValue(wrapper.body, 48))) {
		const fields = derValues(body);
		const [id, value] = [fields[0], fields.at(-1)];
		need(tag === 48 && id?.tag === 6 && value?.tag === 4 && fields.length <= 3, BAD_DER);
		const oid = id.body.toString("hex");
		need(!found.has(oid), `${name} repeats an extension`);
		found.set(oid, value.body);
		if (fields.length < 3) continue;
		const [, critical] = fields;
		need(critical?.tag === 1 && critical.body.toString("hex") === "ff", `${name} has an invalid critical flag`);
		need(UNDERSTOOD.has(oid), `${name} has an unknown critical extension`);
	}
	return found;
}
function certificateChain(raw, trust) {
	const pinned = (text, name) => {
		const bytes = Buffer.from(text, "base64");
		extensionsOf(bytes, name);
		return new X509Certificate(bytes);
	};
	const root = pinned(trust.root, "The pinned root");
	const intermediate = pinned(trust.intermediate, "The pinned intermediate");
	const leaf = new X509Certificate(raw);
	const issued = (child, by) => by.ca && child.checkIssued(by) && child.verify(by.publicKey);
	need(issued(intermediate, root), "The Fulcio intermediate is not signed by the pinned root");
	need(issued(leaf, intermediate), "The signing certificate is not signed by the pinned Fulcio intermediate");
	return [
		leaf,
		intermediate,
		root
	];
}
function checkSigner(leaf, extensions, signer) {
	const field = (number) => {
		const value = extensions.get(FULCIO + number.toString(16).padStart(2, "0"));
		return value === void 0 ? "" : onlyValue(value, 12).toString("utf8");
	};
	need(!extensions.has(BASIC_CONSTRAINTS) && list(leaf.keyUsage).includes(CODE_SIGNING), "The signing certificate is not for code signing");
	const usage = extensions.get(KEY_USAGE);
	const bits = usage === void 0 ? void 0 : onlyValue(usage, 3);
	need(bits !== void 0 && bits.length >= 2 && ((bits[1] ?? 0) & 128) !== 0, "The key usage of the signing certificate is not digital signature");
	need(leaf.publicKey.asymmetricKeyDetails?.namedCurve === "prime256v1", "The key of the signing certificate is not P-256");
	need(leaf.subjectAltName === `URI:${signer}`, "The certificate names another workflow");
	need(field(8) === OIDC_ISSUER, "The certificate names another token issuer");
	need(field(18) === signer, "Another workflow started the signing run");
}
function checkEnvelope(envelope, key) {
	need(at(envelope, "payloadType") === PAYLOAD_TYPE, "The envelope has another payload type");
	const payload = base64(at(envelope, "payload"), "The envelope payload");
	need(list(at(envelope, "signatures")).length === 1, "The envelope does not have exactly one signature");
	const signature = base64(at(envelope, "signatures", 0, "sig"), "The envelope signature");
	const header = `DSSEv1 28 ${PAYLOAD_TYPE} ${payload.length} `;
	need(verify("sha256", Buffer.concat([Buffer.from(header), payload]), key, signature), "The signing certificate did not sign the envelope");
	return {
		payload,
		payloadText: payload.toString("base64"),
		signature: signature.toString("base64")
	};
}
function checkBody(body, envelope, leaf) {
	const { payload, payloadText, signature } = envelope;
	need(at(body, "kind") === "dsse" && at(body, "apiVersion") === "0.0.1", "The log entry is not a dsse 0.0.1 entry");
	const holds = (field, bytes) => at(body, "spec", field, "algorithm") === "sha256" && at(body, "spec", field, "value") === sha256(bytes).toString("hex");
	need(holds("payloadHash", payload), "The log entry is for another payload");
	const sent = {
		payload: payloadText,
		payloadType: PAYLOAD_TYPE,
		signatures: [{ sig: signature }]
	};
	need(holds("envelopeHash", Buffer.from(JSON.stringify(sent))), "The log entry is for another envelope");
	need(list(at(body, "spec", "signatures")).length === 1 && at(body, "spec", "signatures", 0, "signature") === signature, "The log entry is for another signature");
	need(at(body, "spec", "signatures", 0, "verifier") === Buffer.from(leaf.toString()).toString("base64"), "The log entry is for another certificate");
}
function merkleRoot(leaf, index, size, path) {
	need(index < size, "The inclusion proof index is outside the tree");
	const node = (left, right) => sha256(Buffer.of(1), left, right);
	let [hash, position, last] = [
		leaf,
		index,
		size - 1
	];
	for (const sibling of path) {
		need(last > 0, "The inclusion proof is too long");
		need(sibling.length === 32, "An inclusion proof hash is not 32 bytes");
		if (position % 2 === 1 || position === last) {
			hash = node(sibling, hash);
			while (position % 2 === 0 && position > 0) [position, last] = [position / 2, last / 2];
		} else hash = node(hash, sibling);
		[position, last] = [Math.floor(position / 2), Math.floor(last / 2)];
	}
	need(last === 0, "The inclusion proof is too short");
	return hash;
}
function checkpointTree(note, key, logId) {
	const [text = "", signatures = ""] = typeof note === "string" ? note.split("\n\n") : [];
	const prefix = `— ${LOG_NAME} `;
	need(signatures.split("\n").some((line) => {
		if (!line.startsWith(prefix)) return false;
		const signature = base64(line.slice(prefix.length), "The checkpoint signature");
		return signature.subarray(0, 4).equals(logId.subarray(0, 4)) && verify("sha256", Buffer.from(`${text}\n`), key, signature.subarray(4));
	}), "The checkpoint is not signed by the pinned Rekor key");
	const [origin = "", ...tree] = text.split("\n");
	need(origin.startsWith(`${LOG_NAME} - `), "The checkpoint is from another log");
	return tree.slice(0, 2).join("\n");
}
function loggedAt(entry, envelope, leaf, trust) {
	const spki = Buffer.from(trust.logKey, "base64");
	const key = createPublicKey({
		key: spki,
		format: "der",
		type: "spki"
	});
	const logId = sha256(spki);
	need(at(entry, "logId", "keyId") === logId.toString("base64"), "The log entry is not from the pinned Rekor log");
	const body = base64(at(entry, "canonicalizedBody"), "The log entry body");
	checkBody(JSON.parse(body.toString("utf8")), envelope, leaf);
	const proof = at(entry, "inclusionProof");
	const size = integer(at(proof, "treeSize"), "The inclusion proof tree size");
	const rootHash = base64(at(proof, "rootHash"), "The inclusion proof root hash");
	need(checkpointTree(at(proof, "checkpoint", "envelope"), key, logId) === `${size}\n${rootHash.toString("base64")}`, "The checkpoint is for another tree than the inclusion proof");
	const index = integer(at(proof, "logIndex"), "The inclusion proof index");
	const path = list(at(proof, "hashes")).map((hash) => base64(hash, "An inclusion proof hash"));
	need(merkleRoot(sha256(Buffer.of(0), body), index, size, path).equals(rootHash), "The inclusion proof does not lead to the signed root");
	const integratedTime = integer(at(entry, "integratedTime"), "The integrated time");
	const promise = JSON.stringify({
		body: body.toString("base64"),
		integratedTime,
		logID: logId.toString("hex"),
		logIndex: integer(at(entry, "logIndex"), "The log index")
	});
	const promised = at(entry, "inclusionPromise", "signedEntryTimestamp");
	need(verify("sha256", Buffer.from(promise), key, base64(promised, "The signed entry timestamp")), "The signed entry timestamp is not from the pinned Rekor key");
	return integratedTime * 1e3;
}
function verifyBundle(bundle, trust) {
	const material = at(bundle, "verificationMaterial");
	const raw = base64(at(material, "certificate", "rawBytes"), "The signing certificate");
	const extensions = extensionsOf(raw, "The signing certificate");
	const [leaf, ...issuers] = certificateChain(raw, trust);
	checkSigner(leaf, extensions, trust.signer);
	const envelope = checkEnvelope(at(bundle, "dsseEnvelope"), leaf.publicKey);
	const entries = list(at(material, "tlogEntries"));
	need(entries.length > 0, "The bundle has no transparency log entry");
	need(entries.length === 1, "The bundle has more than one transparency log entry");
	const time = loggedAt(entries[0], envelope, leaf, trust);
	const valid = ({ validFrom, validTo }) => {
		const from = Date.parse(validFrom);
		const to = Date.parse(validTo);
		return Number.isFinite(from) && Number.isFinite(to) && from <= time && time <= to;
	};
	need(valid(leaf), "The signing certificate was not valid when the log recorded the signature");
	need(issuers.every(valid), "A pinned certificate was not valid when the log recorded the signature");
	return envelope.payload;
}

// src/installer/fingerprint.ts
const REPOSITORY = "swarm-ax/agent-orchestration";
const DOWNLOADS = `https://github.com/${REPOSITORY}/releases/download`;
const ATTESTATIONS = `https://api.github.com/repos/${REPOSITORY}/attestations`;
const PREDICATE_TYPE = `https://github.com/${REPOSITORY}/engine-identity/v1`;
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const NODE_BUNDLE = "node-bundle";
const MARKER = pythonRegex("\\A[0-9a-f]{12,64}\\Z");
const VERSION_LINE = pythonRegex("\\A  version: *\"([0-9.]+)\" *\\Z");
var Unreachable = class extends InstallError {
	constructor(message) {
		super("offline", message);
	}
};
function skillVersion(skill) {
	const [first, ...lines] = readFileSync(join(skill, "SKILL.md"), "utf8").split("\n");
	const end = first === "---" ? lines.indexOf("---") : 0;
	for (const line of lines.slice(0, Math.max(end, 0))) {
		const version = VERSION_LINE.exec(line)?.[1];
		if (isVersion(version)) return version;
	}
	throw new InstallError("error", `Cannot read the version of ${skill}/SKILL.md`);
}
function skillFingerprint(skill) {
	const version = skillVersion(skill);
	const dir = join(skill, "engine-changes");
	const text = [
		version,
		...(lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true ? readdirSync(dir) : []).filter((name) => {
			const found = MARKER.test(name) ? lstatSync(join(dir, name)) : void 0;
			return found?.isFile() === true && found.size === 0;
		}).sort(),
		""
	].join("\n");
	return {
		version,
		fingerprint: createHash("sha256").update(text).digest("hex")
	};
}
function signedStatement(bundle, trust = TRUST) {
	try {
		return JSON.parse(verifyBundle(bundle, trust).toString("utf8"));
	} catch (error) {
		if (error instanceof InstallError) throw error;
		throw new InstallError("provenance", "The bundle is malformed");
	}
}
function claimsIdentity(bundle) {
	try {
		const payload = Buffer.from(String(at(bundle, "dsseEnvelope", "payload")), "base64");
		return at(JSON.parse(payload.toString("utf8")), "predicateType") === PREDICATE_TYPE;
	} catch {
		return false;
	}
}
async function attestations(fingerprint, get) {
	const url = `${ATTESTATIONS}/sha256:${fingerprint}?per_page=100`;
	let reply;
	try {
		const response = await get(url, {
			signal: AbortSignal.timeout(15e3),
			redirect: "error"
		});
		if (response.status === 404) return [];
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		reply = await response.json();
	} catch (error) {
		throw new Unreachable(`Cannot read ${url}: ${messageOf(error)}`);
	}
	return list(at(reply, "attestations")).map((entry) => at(entry, "bundle"));
}
async function resolveEngine(skill, { fetch: get = fetch, trust = TRUST } = {}) {
	const { version, fingerprint } = skillFingerprint(skill);
	const claims = (await attestations(fingerprint, get)).filter(claimsIdentity);
	if (claims.length === 0) throw new InstallError("offline", `No engine is signed for the fingerprint ${fingerprint}`);
	const answers = /* @__PURE__ */ new Set();
	const rejections = /* @__PURE__ */ new Set();
	for (const claim of claims) {
		let statement;
		try {
			statement = signedStatement(claim, trust);
		} catch (error) {
			rejections.add(messageOf(error));
			continue;
		}
		if (at(statement, "_type") !== STATEMENT_TYPE || at(statement, "predicateType") !== "https://github.com/swarm-ax/agent-orchestration/engine-identity/v1") throw new InstallError("provenance", `A signed answer for ${fingerprint} is not an identity statement`);
		if (!list(at(statement, "subject")).some((subject) => at(subject, "digest", "sha256") === fingerprint)) throw new InstallError("provenance", `A signed answer is not for ${fingerprint}`);
		const { sourceHash, assets, node } = parseContentManifest(at(statement, "predicate"), DOWNLOADS);
		const rows = [...assets, [NODE_BUNDLE, node]].map(([target, { sha256, bytes }]) => [
			version,
			target,
			sha256,
			sourceHash,
			bytes
		].join(" "));
		answers.add(rows.sort().join("\n") + "\n");
	}
	const [rows, conflict] = answers;
	if (rows === void 0) throw new InstallError("provenance", `No answer for ${fingerprint} has a trusted signature: ${[...rejections].join("; ")}`);
	if (conflict !== void 0) throw new InstallError("provenance", `${fingerprint} is signed for more than one engine`);
	return rows;
}
async function runResolve([skill = "", expected = ""], options = {}) {
	try {
		const { fingerprint } = skillFingerprint(skill);
		if (fingerprint !== expected) throw new InstallError("error", `The launcher computed ${expected}, not ${fingerprint}`);
		process.stdout.write(await resolveEngine(skill, options));
		return 0;
	} catch (error) {
		console.error(`orch: engine fingerprint: ${messageOf(error)}`);
		if (error instanceof Unreachable) return 4;
		return error instanceof InstallError && error.reason === "offline" ? 3 : 1;
	}
}
process.exitCode = await runResolve(process.argv.slice(2));

export { PREDICATE_TYPE, resolveEngine, runResolve, signedStatement, skillFingerprint };
