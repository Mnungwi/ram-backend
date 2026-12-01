// Client for the local fingerprint matcher service (../fingerprint-matcher,
// SourceAFIS). It compares two fingerprint images — phone-camera photos or
// USB scanner captures, in any combination — and returns a similarity score.
const fs = require("fs");

const MATCHER_URL = process.env.FINGERPRINT_MATCHER_URL || "http://127.0.0.1:5055";

/**
 * @param {{path: string, source: "camera"|"usb_scanner"}} probe
 * @param {{path: string, source: "camera"|"usb_scanner"}} candidate
 * @returns {Promise<{score: number, matched: boolean, threshold: number}>}
 * Throws if the matcher service is unreachable or rejects the images.
 */
const matchFingerprints = async (probe, candidate) => {
  const toJson = (s) => ({ image: fs.readFileSync(s.path).toString("base64"), source: s.source });
  let res;
  try {
    res = await fetch(`${MATCHER_URL}/match`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ probe: toJson(probe), candidate: toJson(candidate) }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new Error(`Fingerprint matcher service is not reachable at ${MATCHER_URL}`);
  }
  const body = await res.json();
  if (!res.ok) {
    const err = new Error(body.error || `Fingerprint matcher error (${res.status})`);
    // 422: one image has no usable fingerprint — "probe" or "candidate"
    err.unusableSample = res.status === 422 ? body.sample || null : null;
    throw err;
  }
  return body;
};

/**
 * Checks that a capture shows usable ridges (camera photos can be blurred,
 * too dark, or the finger too small). Scanner captures always pass.
 * @returns {Promise<{ok: boolean, reason?: string}>}
 * Throws if the matcher service is unreachable.
 */
const checkFingerprintQuality = async (sample) => {
  let res;
  try {
    res = await fetch(`${MATCHER_URL}/quality`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image: fs.readFileSync(sample.path).toString("base64"), source: sample.source }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new Error(`Fingerprint matcher service is not reachable at ${MATCHER_URL}`);
  }
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `Fingerprint matcher error (${res.status})`);
  return body;
};

module.exports = { matchFingerprints, checkFingerprintQuality };
