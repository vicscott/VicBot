/**
 * The release version comparison shared by the daemon, the page and the native Android shell.
 *
 * A release tag is `v1.2.3` but a feed may name `1.2.3` or a prerelease such as `1.2.3-beta.1`; one
 * comparison keeps the three consumers from disagreeing about whether an update is newer.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/i, "");
    const [core = "", pre = ""] = clean.split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { maj: nums[0] ?? 0, min: nums[1] ?? 0, pat: nums[2] ?? 0, pre };
  };
  const x = parse(a);
  const y = parse(b);
  if (x.maj !== y.maj) return x.maj - y.maj;
  if (x.min !== y.min) return x.min - y.min;
  if (x.pat !== y.pat) return x.pat - y.pat;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre);
}
