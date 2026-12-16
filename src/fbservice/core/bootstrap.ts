export interface Bootstrap {
  dataDir: string;
  /** base64, 32 bytes */
  key: string;
  token: string;
  version: string;
  browserExecutablePath: string;
}

function str(o: any, field: string): string {
  const v = o?.[field];
  if (typeof v !== 'string' || !v) throw new Error(`bootstrap: missing or invalid "${field}"`);
  return v;
}

/** Parses the single JSON line the host writes to stdin. Throws (without echoing secrets) on any bad field. */
export function parseBootstrap(line: string): Bootstrap {
  let o: any;
  try { o = JSON.parse(line); } catch { throw new Error('bootstrap: not valid JSON'); }
  if (!o || typeof o !== 'object') throw new Error('bootstrap: not an object');
  const b: Bootstrap = {
    dataDir: str(o, 'dataDir'),
    key: str(o, 'key'),
    token: str(o, 'token'),
    version: str(o, 'version'),
    browserExecutablePath: str(o, 'browserExecutablePath'),
  };
  const key = Buffer.from(b.key, 'base64');
  if (key.length !== 32) throw new Error('bootstrap: "key" must be 32 bytes (base64)');
  return b;
}
