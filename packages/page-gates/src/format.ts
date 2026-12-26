import type { Finding, PageReport } from "./types.js";

/** One line for each finding, for a terminal or a test's failure message. */
export function formatFindings(report: PageReport): string {
  if (report.findings.length === 0) return "no findings";
  return report.findings.map((finding: Finding): string => {
    const where: string = [finding.state, finding.theme].filter((part: string | undefined): part is string => part !== undefined).join(", ");
    return `${finding.gate}${where === "" ? "" : ` (${where})`}: ${finding.reason}\n    at ${finding.selector}`;
  }).join("\n");
}
