"""Reject identity joins outside the shared admission boundary."""

import ast

_READERS = {
    "orch_gate_identity_refs", "orch_gate_identity_views", "orch_identity_scope_io",
    "orch_repo_identity", "orch_store", "orch_ledger", "orch_cap_update", "orch_scope",
    "orch_merge_review", "orch_escalation", "orch_ranking", "orch_select", "orch_launch",
}
_FORGE = {"landing_ref_key", "policy_scope", "github_receipt_key", "_legacy_pr_url_key"}
_FIELDS = {"ref", "raw_ref", "label", "repo", "project", "repo_name"}
_HELPERS = {"_clean_ref", "_ledger_ref_key", "_land_ref_key", "cap_ref_key"}


# Narrow adapter and configuration parsing exceptions. None joins ledger evidence.
_PARSE = {
    ("orch_landing_preflight", "_read_landing_range", "landing_ref_key"),
    ("orch_landing_followups", "_legacy_policy_key", "_legacy_pr_url_key"),
    ("orch_landing_followups", "_legacy_item_refs", "policy_scope"),
}
# Non-admission reports, command construction and quota labels.
_REPORTS = {
    # Input parsing, compatibility diagnostics and the frozen unresolved count projection.
    "orch_gate_identity_refs": {"_resolve_input", "_decode", "_compare_refs", "input_remote"},
    "orch_identity_scope_io": {"legacy_scoped_hit"},
    "orch_ledger": {"skill_version_counts", "read_ledger_refs", "_usage_rows"},
    "orch_selection_receipts": {"audit", "_valid_binding"},
    "orch_dispatch_quota": {"_window_seconds", "_add"},
    "orch_store": {"query_ref"},
    "orch_review_plan": {"_alternate_ref"},
    "orch_landing_followups": {"_done_hint", "_resolve_landing_hold", "_legacy_item_refs"},
}
# Pin exact expressions for transport assertions and policy checks in mixed readers.
_CHECKS = {
    # Locality evidence collected inside the projection, before issuing an identity.
    "orch_identity_scope_io": {
        "core._clean_ref(row['ref']) == row['ref']", "core._alias_repo(r['repo'], aliases) != canon_req",
        "e.raw_ref == raw_ref", "e.raw_ref in (linked_issue_live_links or ())", "e.project == local",
    },
    "orch_landing_preflight": {
        "state.get('target') != ref", "current['repo'].lower() == a.target.split('#')[0]",
        "item.repo != current['repo']", "a.ref != item.ref",
    },
    "orch_landing_queue_receipt": {"a.target != item.ref", "saved.get('target') != item.ref", "saved.get('repo') != item.repo", "saved.get('ref') != item.ref"},
    "orch_landing_policy": {"legacy_item['repo'] != repo", "attestation.get('target') != item.ref"},
    "orch_landing": {"ref['ref'] != 'refs/heads/' + branch"},
    "orch_landing_check": {"evidence.get('target') != ref", "row['ref'] != ref", "core._alias_repo(row['repo'], aliases) == repo"},
    "orch_review_cap": {"repo == local"},
    "orch_review_rounds": {"repo == core._log_repo(None, aliases, root)", "repo == core._log_repo(None, aliases, repo_dir)"},
    # Standalone ledger reads and the diagnostic input of shadow_match.
    "orch_ledger": {"_alias_repo(row.get('repo'), aliases) == repo", "row.get('ref') == ref"},
}


def _name(node):
    return getattr(node, "id", getattr(node, "attr", ""))


def _identity_field(node):
    if isinstance(node, ast.Subscript):
        return getattr(node.slice, "value", None)
    if isinstance(node, ast.Call) and _name(node.func) == "get" and node.args:
        return getattr(node.args[0], "value", None)
    return _name(node)


def _identity_operand(node):
    if isinstance(node, ast.BoolOp) and isinstance(node.op, ast.Or):
        return any(map(_identity_operand, node.values))
    if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
        return any(map(_identity_operand, node.elts))
    if isinstance(node, ast.Call):
        if _name(node.func) in _HELPERS:
            return True
        if _name(node.func) in {"strip", "lower", "casefold", "removesuffix"} and isinstance(node.func, ast.Attribute):
            return _identity_operand(node.func.value)
        if _name(node.func) in {"_alias_repo", "str"} and node.args:
            return _identity_operand(node.args[0])
    return _identity_field(node) in _FIELDS


class _Visitor(ast.NodeVisitor):
    function = ""

    def __init__(self, module, report):
        self.module = module
        self.report = report

    def visit_FunctionDef(self, node):
        previous, self.function = self.function, node.name
        self.generic_visit(node)
        self.function = previous

    visit_AsyncFunctionDef = visit_FunctionDef

    def reject(self, node, rule):
        self.report.error(rule, f"{self.module}.py:{node.lineno} {self.function}: {ast.unparse(node)}; "
                          "action: discover candidates with Scope and use IdentityBoundary.same_item")

    diagnostic = False

    def visit_Assign(self, node):
        if (self.module, self.function) in {("orch_scope", "_scope_receipts"), ("orch_review_rounds", "_review_rows")} and (
                len(node.targets) == 1 and _name(node.targets[0]) == "named" and isinstance(node.value, ast.Call)
                and _name(node.value.func) == "matches_row"):
            self.diagnostic = True
            self.generic_visit(node)
            self.diagnostic = False
        else:
            self.generic_visit(node)

    def visit_Attribute(self, node):
        name = _name(node)
        if isinstance(node.ctx, ast.Load) and name in _FORGE and (self.module, self.function, name) not in _PARSE:
            self.reject(node, "identity-forge")
        self.generic_visit(node)

    visit_Name = visit_Attribute

    def visit_ImportFrom(self, node):
        if node.module and node.module.split(".")[-1] == "orch_forge" and any(a.name in _FORGE for a in node.names):
            self.reject(node, "identity-forge")

    def visit_Call(self, node):
        name = _name(node.func)
        trusted_pass = (self.module, self.function) == ("orch_landing_check", "included")
        if name == "matches_row" and not self.diagnostic and not trusted_pass:
            self.reject(node, "identity-project")
        index = {"shadow_match": 1, "compare_row": 2}.get(name)
        for child in ast.iter_child_nodes(node):
            previous = self.diagnostic
            if index is not None and len(node.args) > index and child is node.args[index]:
                self.diagnostic = True
            self.visit(child)
            self.diagnostic = previous

    def visit_Compare(self, node):
        self.generic_visit(node)
        if self.diagnostic or self.function in _REPORTS.get(self.module, ()):
            return
        if self.module in _CHECKS and ast.unparse(node) in _CHECKS[self.module]:
            return
        for left, op, right in zip([node.left, *node.comparators], node.ops, node.comparators):
            if not isinstance(op, (ast.Eq, ast.NotEq, ast.In, ast.NotIn)):
                continue
            if any(isinstance(x, ast.Constant) and x.value in ("", None) for x in (left, right)):
                continue
            if isinstance(op, (ast.In, ast.NotIn)) and isinstance(left, ast.Constant):
                continue
            if _identity_operand(left) or _identity_operand(right):
                self.reject(node, "identity-raw")
                break


def check_identity_boundary(tree, module, report):
    if module in _READERS or module.startswith(("orch_dispatch_", "orch_selection_", "orch_review_", "orch_landing")):
        _Visitor(module, report).visit(tree)
