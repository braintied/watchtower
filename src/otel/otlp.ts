/**
 * OTLP/HTTP JSON (the stable protobuf-JSON mapping) to flat records.
 *
 * Only the transport is parsed here; what the records mean is in
 * genai.ts. Binary protobuf is not accepted: point the exporter at
 * Watchtower with protocol http/json.
 */

export type Attrs = Record<string, string | number | boolean | null | unknown[] | Record<string, unknown>>;

export interface OtelRecord {
  kind: 'log' | 'span';
  /** event.name, the log's eventName, or the span name. */
  name: string;
  /** ISO time. */
  at: string;
  attrs: Attrs;
  resource: Attrs;
  body?: string;
  /** Spans: 2 is ERROR in OTLP. */
  status_code?: number;
  status_message?: string;
  duration_ms?: number;
}

interface AnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number;
  doubleValue?: number;
  bytesValue?: string;
  arrayValue?: { values?: AnyValue[] };
  kvlistValue?: { values?: KeyValue[] };
}
interface KeyValue {
  key: string;
  value?: AnyValue;
}

export function anyValue(v: AnyValue | undefined): Attrs[string] {
  if (v === undefined || v === null) return null;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.arrayValue !== undefined) return (v.arrayValue.values ?? []).map(anyValue);
  if (v.kvlistValue !== undefined) return attrs(v.kvlistValue.values) as Record<string, unknown>;
  if (v.bytesValue !== undefined) return null; // never stored
  return null;
}

export function attrs(kvs: KeyValue[] | undefined): Attrs {
  const out: Attrs = {};
  for (const kv of kvs ?? []) if (typeof kv?.key === 'string') out[kv.key] = anyValue(kv.value);
  return out;
}

function iso(nano: string | number | undefined): string {
  const n = Number(nano ?? 0);
  return new Date(n > 0 ? Math.floor(n / 1e6) : Date.now()).toISOString();
}

const asArray = (x: unknown): Array<Record<string, unknown>> => (Array.isArray(x) ? (x as Array<Record<string, unknown>>) : []);

export const MAX_RECORDS = 5000;

export function parseLogs(body: unknown): OtelRecord[] {
  const out: OtelRecord[] = [];
  for (const rl of asArray((body as { resourceLogs?: unknown })?.resourceLogs)) {
    const resource = attrs((rl.resource as { attributes?: KeyValue[] } | undefined)?.attributes);
    for (const sl of asArray(rl.scopeLogs)) {
      for (const lr of asArray(sl.logRecords)) {
        if (out.length >= MAX_RECORDS) return out;
        const a = attrs(lr.attributes as KeyValue[]);
        const b = anyValue(lr.body as AnyValue);
        const name = String(a['event.name'] ?? lr.eventName ?? (typeof b === 'string' && /^[\w.]+$/.test(b) ? b : '') ?? '');
        out.push({ kind: 'log', name, at: iso((lr.timeUnixNano ?? lr.observedTimeUnixNano) as string), attrs: a, resource, body: typeof b === 'string' ? b : undefined });
      }
    }
  }
  return out;
}

export function parseTraces(body: unknown): OtelRecord[] {
  const out: OtelRecord[] = [];
  for (const rs of asArray((body as { resourceSpans?: unknown })?.resourceSpans)) {
    const resource = attrs((rs.resource as { attributes?: KeyValue[] } | undefined)?.attributes);
    for (const ss of asArray(rs.scopeSpans)) {
      for (const sp of asArray(ss.spans)) {
        if (out.length >= MAX_RECORDS) return out;
        const start = Number(sp.startTimeUnixNano ?? 0);
        const end = Number(sp.endTimeUnixNano ?? 0);
        const status = (sp.status ?? {}) as { code?: number | string; message?: string };
        const code = status.code === 'STATUS_CODE_ERROR' ? 2 : Number(status.code ?? 0);
        out.push({
          kind: 'span',
          name: String(sp.name ?? ''),
          at: iso(sp.startTimeUnixNano as string),
          attrs: attrs(sp.attributes as KeyValue[]),
          resource,
          status_code: code,
          status_message: status.message,
          duration_ms: start > 0 && end >= start ? Math.round((end - start) / 1e6) : undefined,
        });
      }
    }
  }
  return out;
}
