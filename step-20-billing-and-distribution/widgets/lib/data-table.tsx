import { alignClass, formatValue } from "./format";
import type { Cell, Column } from "./types";

/** DataTable: rows under typed columns, formatted and aligned by the column's format. */
export function DataTable(props: { columns: Column[]; rows: Record<string, Cell>[]; caption?: string; more?: number }) {
  const { columns, rows, caption, more } = props;
  if (rows.length === 0) return <p className="status">Nothing to show.</p>;
  return (
    <div className="scroll">
      <table>
        {caption && <caption className="visually-hidden">{caption}</caption>}
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={alignClass(c.format)}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={String(r[columns[0]!.key] ?? i)}>
              {columns.map((c) => (
                <td key={c.key} className={alignClass(c.format)}>
                  {formatValue(r[c.key], c.format)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {more ? (
          <tfoot>
            <tr>
              <td colSpan={columns.length}>{more} more not shown</td>
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}
