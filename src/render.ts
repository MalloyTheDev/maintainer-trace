import type { DecisionTrace, Finding } from "./model.ts";

function subjectLabel(trace: DecisionTrace): string {
  const kind = trace.subject.type === "issue" ? "Issue" : "PR";
  return `${kind} #${trace.subject.number}`;
}

function stateLabel(finding: Finding): string {
  return finding.outcome.toUpperCase().padEnd(7);
}

export function renderTerminal(trace: DecisionTrace): string {
  const lines = [
    "MAINTAINERTRACE DECISION TRACE",
    `${subjectLabel(trace)}  Priority: ${trace.reviewPriority.level.toUpperCase()}`,
    `Repository: ${trace.subject.repository}`,
    `Trace: ${trace.traceId}`,
    `Coverage: ${trace.coverage.status.toUpperCase()}`,
    "",
    "Findings",
  ];

  for (const item of trace.findings) {
    lines.push(`  ${stateLabel(item)} ${item.title}`);
    lines.push(`          ${item.summary}`);
    lines.push(`          Evidence: ${item.evidence.join(", ")}`);
  }

  lines.push("", "Attention routing");
  for (const reason of trace.reviewPriority.reasons) {
    lines.push(`  - ${reason.summary} [${reason.findingId}]`);
  }

  lines.push("", "Limits");
  for (const limitation of trace.limitations) {
    lines.push(`  - ${limitation}`);
  }

  lines.push(
    "",
    `Integrity: sha256:${trace.integrity.decisionDigest}`,
    "Run `maintainer-trace verify <trace.json>` to verify the evidence chain.",
  );
  return `${lines.join("\n")}\n`;
}

export function renderMarkdown(trace: DecisionTrace): string {
  const lines = [
    `## MaintainerTrace: ${trace.reviewPriority.level.toUpperCase()} priority`,
    "",
    `**${subjectLabel(trace)}:** ${trace.subject.title}`,
    `**Trace:** \`${trace.traceId}\`  `,
    `**Coverage:** ${trace.coverage.status.toUpperCase()}  `,
    `**Head:** \`${trace.subject.headSha ?? "not applicable"}\``,
    "",
    "| Result | Finding | Evidence-backed explanation |",
    "|---|---|---|",
  ];

  for (const item of trace.findings) {
    lines.push(
      `| ${item.outcome.toUpperCase()} | ${item.title} | ${item.summary} (${item.evidence.map((id) => `\`${id}\``).join(", ")}) |`,
    );
  }

  lines.push(
    "",
    "> Priority routes maintainer attention. It is not a merge recommendation, defect-severity score, or safety claim.",
    "",
    `<details><summary>Known limits</summary>`,
    "",
    ...trace.limitations.map((item) => `- ${item}`),
    "",
    "</details>",
    "",
  );
  return lines.join("\n");
}
