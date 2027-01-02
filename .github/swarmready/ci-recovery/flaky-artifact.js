export function safeFile(file) {
    return (typeof file === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._/@+-]{0,239}$/u.test(file) &&
        file.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
}
function record(value, keys) {
    return (typeof value === "object" &&
        value !== null &&
        Object.getPrototypeOf(value) === Object.prototype &&
        Object.keys(value).every((key) => keys.includes(key)));
}
function trigger(value) {
    return (value === "cpuSome" ||
        value === "cpuFull" ||
        value === "memoryFull" ||
        value === "throttledPeriods" ||
        value === "stealRatio");
}
function testName(value) {
    return (typeof value === "string" &&
        value.length > 0 &&
        value.length <= 200 &&
        !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value));
}
function entry(value) {
    if (!record(value, [
        "file",
        "classification",
        "triggers",
        "tests",
        "isolatedDurationMs",
        "performanceMarginWarning",
    ]))
        return null;
    const { file, classification, triggers: rawTriggers = [], tests: rawTests = [], isolatedDurationMs = null, performanceMarginWarning = false, } = value;
    if (!Array.isArray(rawTriggers) ||
        rawTriggers.length > 5 ||
        !Array.isArray(rawTests) ||
        rawTests.length > 20)
        return null;
    // Materialize holes as undefined so every slot is validated.
    const triggers = Array.from(rawTriggers);
    const tests = Array.from(rawTests);
    if (!safeFile(file) ||
        (classification !== "intermittent-test" &&
            classification !== "contention-cpu" &&
            classification !== "contention-memory" &&
            classification !== "contention-mixed") ||
        !triggers.every(trigger) ||
        new Set(triggers).size !== triggers.length ||
        !tests.every(testName) ||
        (isolatedDurationMs !== null &&
            (typeof isolatedDurationMs !== "number" ||
                !Number.isFinite(isolatedDurationMs) ||
                isolatedDurationMs < 0 ||
                isolatedDurationMs > 86400000)) ||
        typeof performanceMarginWarning !== "boolean")
        return null;
    return { file, classification, triggers, tests, isolatedDurationMs, performanceMarginWarning };
}
export function parseFlakyRecoveryArtifact(input) {
    if (!record(input, ["schema", "entries"]) ||
        input.schema !== 1 ||
        !Array.isArray(input.entries) ||
        input.entries.length < 1 ||
        input.entries.length > 50)
        return { ok: false, artifact: null, reason: "Provide schema 1 with 1 to 50 entries." };
    const entries = [];
    for (const raw of input.entries) {
        const item = entry(raw);
        if (item === null)
            return {
                ok: false,
                artifact: null,
                reason: "Provide a safe relative file path and valid recovery evidence.",
            };
        entries.push(item);
    }
    return { ok: true, artifact: { schema: 1, entries }, reason: null };
}
