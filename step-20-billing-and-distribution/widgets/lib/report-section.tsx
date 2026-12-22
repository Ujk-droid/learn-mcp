import type { ReactNode } from "react";

/**
 * ReportSection: a titled block of a dashboard or report. Every panel sits
 * in one, so headings, spacing and the reading order are the same everywhere.
 */
export function ReportSection(props: { title?: string; children: ReactNode }) {
  return (
    <section className="report-section">
      {props.title && <h2>{props.title}</h2>}
      {props.children}
    </section>
  );
}

/** A short line of plain text in a report: a note, an empty state, a caveat. */
export function ReportNote({ text }: { text: string }) {
  return <p className="note">{text}</p>;
}
