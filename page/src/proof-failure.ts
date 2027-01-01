// Why a proof failed, in the page's words: what the proof server, or a gateway in front of it, did with the request, and
// what the user can do about it. A browser sees no reply at all when a gateway's error page comes back without CORS
// headers, so that case says so rather than leaving the user with a CORS error.

import { PROOF_SERVER_IMAGE, proofServerCommand } from './settings.ts';

/** Why the proof server failed a proof, in the page's words, with the line that starts a proof server of one's own. */
export interface ProofFailure {
  message: string;
  dockerLine: string;
}

/** The HTTP status and the text of an error and its causes, however deep midnight-js and the ledger nested them. */
function failureFacts(e: unknown): { status?: number; text: string } {
  let status: number | undefined;
  const texts: string[] = [];
  for (let cur: unknown = e, depth = 0; cur !== undefined && cur !== null && depth < 8; depth++) {
    if (typeof cur === 'object') {
      const o = cur as { status?: unknown; name?: unknown; message?: unknown; cause?: unknown };
      if (status === undefined && typeof o.status === 'number') status = o.status;
      texts.push(`${String(o.name ?? '')}: ${String(o.message ?? '')}`);
      cur = o.cause;
    } else {
      texts.push(String(cur));
      break;
    }
  }
  const text = texts.join(' | ');
  status ??= Number(/code="(\d{3})"/.exec(text)?.[1]) || undefined;
  return { status, text };
}

/** Describes a failed proof: what the proof server (or what stands in front of it) did, and what the user can do. */
export function describeProofFailure(e: unknown, proofServer: string, circuit: string, timeoutMs: number): ProofFailure {
  const host = new URL(proofServer).host;
  const { status, text } = failureFacts(e);
  const dockerLine = proofServerCommand('http://localhost:6300');
  const ownServer = 'Run a proof server of your own with Docker, set http://localhost:6300 as the proof server in Settings, Save, and try again. Nothing was submitted.';
  const big = /^withdraw_/.test(circuit) ? ' A withdrawal\'s request carries a prover key of about 570 MB, more than shared proof servers are set up to take.' : '';
  let what: string;
  if (/TimeoutError|timed out|aborted/i.test(text)) {
    what = `${host} had not answered the proof of ${circuit} after ${timeoutMs / 60_000} minutes, so the page stopped waiting.`;
  } else if (status === 500) {
    what = `${host} failed while proving ${circuit} (HTTP 500). Proof servers before ${PROOF_SERVER_IMAGE.split(':')[1]} fail this way on most circuits.`;
  } else if (status === 502 || status === 503 || status === 504) {
    what = `The gateway in front of ${host} gave up on the proof of ${circuit} (HTTP ${status}).${big}`;
  } else if (status === 403 || status === 413) {
    what = `${host} refused the proof request for ${circuit} as too large (HTTP ${status}).${big}`;
  } else if (status !== undefined) {
    what = `${host} refused the proof of ${circuit} (HTTP ${status}).`;
  } else {
    what = `The proof request for ${circuit} to ${host} failed without an answer the browser could read: the server was unreachable, or an error page came back from a gateway in front of it (the browser reports that as a CORS error, as such pages carry no CORS headers).${big}`;
  }
  return { message: `${what} ${ownServer}`, dockerLine };
}
