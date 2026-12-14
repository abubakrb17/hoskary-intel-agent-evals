export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-20b';

export function normalizeSourceUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.replace(/\/+$/, '');
    const params = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!/^(utm_|fbclid|gclid|ref|source)/i.test(k)) params.append(k, v);
    }
    const qs = params.toString();
    return `${parsed.protocol}//${host}${pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return rawUrl.trim().toLowerCase().replace(/\/+$/, '');
  }
}

export async function runHotelTravelIntelAgent() {
  throw new Error(
    'Offline execution runs inside the private Hoskary repo (full results are in evals/results/latest-offline.json). Run with --mode=live to benchmark https://hoskary.com/api/intel/query.'
  );
}
