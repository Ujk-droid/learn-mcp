import { formatValue } from "./format";
import type { Format } from "./types";

/**
 * BarChart: horizontal bars drawn as plain SVG (no chart library, so the
 * bundle stays small and nothing is fetched). Horizontal, so long product
 * and supplier names stay readable at chat width. The same numbers are
 * always in a DataTable too, for screen readers and copying.
 */
export function BarChart(props: { title: string; bars: { label: string; value: number }[]; format?: Format }) {
  const { bars, title } = props;
  const format = props.format ?? "money";
  if (bars.length === 0) return <p className="status">No data for this chart.</p>;
  const max = Math.max(...bars.map((b) => b.value), 1);
  const row = 24;
  const labelWidth = 170;
  const width = 600;
  const barSpace = width - labelWidth - 90;
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${bars.length * row + 4}`} role="img" aria-label={`${title}, highest ${formatValue(max, format)}`}>
      {bars.map((b, i) => {
        const y = i * row + 2;
        const w = Math.max(2, (b.value / max) * barSpace);
        return (
          <g key={b.label}>
            <text x={labelWidth - 8} y={y + 15} textAnchor="end">
              {b.label.length > 24 ? `${b.label.slice(0, 23)}…` : b.label}
            </text>
            <rect className="bar" x={labelWidth} y={y + 3} width={w} height={row - 8} rx={3} />
            <text className="value" x={labelWidth + w + 6} y={y + 15}>
              {formatValue(b.value, format)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
