// XAdES-T: verification of the signature time-stamps (RFC 3161 tokens in xades:SignatureTimeStamp) of a document,
// without external libraries (DER parsing + WebCrypto). Nothing is requested from a time-stamping authority: the
// viewer makes no network requests, it only checks time-stamps already present in the file.
//
// Checked: the time-stamp covers this signature (message imprint = hash of the canonicalized ds:SignatureValue),
// the token is intact (messageDigest of TSTInfo) and signed by the certificate it contains, which must be meant for
// time-stamping (extended key usage) and valid at the time of the token. Like the signature itself, the TSA certificate
// is NOT checked against a CA (chain, revocation).
import { DSIG, canonicalize, parseCertificate, fingerprint } from './dsig.js';
import { certInfo, EKU_TIMESTAMPING } from './pki.js';

const XADES_NS = 'http://uri.etsi.org/01903/';
const C14N_DEFAULT = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315'; // XAdES default for time-stamps
const C14N = {
	'http://www.w3.org/TR/2001/REC-xml-c14n-20010315': false,
	'http://www.w3.org/TR/2001/REC-xml-c14n-20010315#WithComments': false,
	'http://www.w3.org/2001/10/xml-exc-c14n#': true,
	'http://www.w3.org/2001/10/xml-exc-c14n#WithComments': true,
};
const HASH_OID = {
	'1.3.14.3.2.26': 'SHA-1',
	'2.16.840.1.101.3.4.2.1': 'SHA-256',
	'2.16.840.1.101.3.4.2.2': 'SHA-384',
	'2.16.840.1.101.3.4.2.3': 'SHA-512',
};
const SIG_OID = { // signature algorithm -> { type, hash (null = the digestAlgorithm of the SignerInfo) }
	'1.2.840.113549.1.1.1': { type: 'rsa', hash: null },
	'1.2.840.113549.1.1.5': { type: 'rsa', hash: 'SHA-1' },
	'1.2.840.113549.1.1.11': { type: 'rsa', hash: 'SHA-256' },
	'1.2.840.113549.1.1.12': { type: 'rsa', hash: 'SHA-384' },
	'1.2.840.113549.1.1.13': { type: 'rsa', hash: 'SHA-512' },
	'1.2.840.10045.4.3.2': { type: 'ec', hash: 'SHA-256' },
	'1.2.840.10045.4.3.3': { type: 'ec', hash: 'SHA-384' },
	'1.2.840.10045.4.3.4': { type: 'ec', hash: 'SHA-512' },
};
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_TST_INFO = '1.2.840.113549.1.9.16.1.4';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';

class TsError extends Error {
	constructor(code, arg = '') { super(code); this.code = code; this.arg = arg; }
}
const fail = (code, arg) => { throw new TsError(code, arg); };

/* ------------------------------ DER ------------------------------ */

function el(buf, off = 0) {
	if (off + 2 > buf.length) fail('tsFormat');
	const tag = buf[off];
	let len = buf[off + 1], p = off + 2;
	if (len === 0x80) fail('tsFormat'); // BER indefinite length
	if (len & 0x80) {
		const n = len & 0x7f;
		len = 0;
		for (let i = 0; i < n; i++) len = len * 256 + buf[p++];
	}
	if (p + len > buf.length) fail('tsFormat');
	return { tag, hdr: off, start: p, end: p + len };
}
function kids(buf, n) {
	const out = [];
	for (let p = n.start; p < n.end;) { const c = el(buf, p); out.push(c); p = c.end; }
	return out;
}
const body = (buf, n) => buf.subarray(n.start, n.end);
const whole = (buf, n) => buf.subarray(n.hdr, n.end);
function oid(buf, n) {
	if (n.tag !== 0x06) fail('tsFormat');
	const b = body(buf, n);
	const parts = [Math.floor(b[0] / 40), b[0] % 40];
	let v = 0;
	for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { parts.push(v); v = 0; } }
	return parts.join('.');
}
function octets(buf, n) {
	if (!(n.tag & 0x20)) return body(buf, n);
	const parts = kids(buf, n).map(k => octets(buf, k));
	const r = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
	let o = 0;
	for (const p of parts) { r.set(p, o); o += p.length; }
	return r;
}
/** GeneralizedTime, also with fractional seconds (YYYYMMDDHHMMSS[.fff]Z). */
function genTime(buf, n) {
	const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:[.,](\d+))?Z$/.exec(new TextDecoder().decode(body(buf, n)));
	if (!m) fail('tsFormat');
	const ms = m[7] ? Math.round(Number('0.' + m[7]) * 1000) : 0;
	return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms));
}
/** ECDSA-Sig-Value (DER SEQUENCE of r, s) -> the raw r||s form WebCrypto expects. */
function ecdsaRaw(sig, curve) {
	const size = { 'P-256': 32, 'P-384': 48, 'P-521': 66 }[curve];
	const [r, s] = kids(sig, el(sig));
	const out = new Uint8Array(size * 2);
	for (const [i, n] of [[0, r], [1, s]]) {
		let b = body(sig, n);
		while (b.length > size && b[0] === 0) b = b.subarray(1);
		if (b.length > size) fail('tsFormat');
		out.set(b, i * size + size - b.length);
	}
	return out;
}
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const digest = async (hash, data) => new Uint8Array(await crypto.subtle.digest(hash, data));
const b64 = s => Uint8Array.from(atob(s.replace(/\s+/g, '')), c => c.charCodeAt(0));

/* ------------------------------ token ------------------------------ */

/**
 * Verifies one RFC 3161 time-stamp token (CMS SignedData with TSTInfo) against the time-stamped data.
 * Returns { time, tsa (certificate info), fpTsa }; throws TsError when it does not hold.
 */
async function verifyToken(token, data) {
	const ci = kids(token, el(token));
	if (oid(token, ci[0]) !== OID_SIGNED_DATA) fail('tsFormat');
	const sd = kids(token, kids(token, ci[1])[0]); // [0] EXPLICIT SignedData
	let i = 2; // version, digestAlgorithms
	const encap = kids(token, sd[i++]);
	if (oid(token, encap[0]) !== OID_TST_INFO || !encap[1]) fail('tsFormat');
	const tstDer = octets(token, kids(token, encap[1])[0]);
	const certs = [];
	if (sd[i] && sd[i].tag === 0xa0) { for (const c of kids(token, sd[i])) if (c.tag === 0x30) certs.push(whole(token, c).slice()); i++; }
	if (sd[i] && sd[i].tag === 0xa1) i++; // CRLs
	const signerInfos = kids(token, sd[i]);
	if (signerInfos.length !== 1) fail('tsFormat');

	// TSTInfo: version, policy, messageImprint, serialNumber, genTime, ...
	const tst = kids(tstDer, el(tstDer));
	const [mAlg, mHash] = kids(tstDer, tst[2]);
	const imprintHash = HASH_OID[oid(tstDer, kids(tstDer, mAlg)[0])];
	if (!imprintHash) fail('tsAlg');
	if (!same(await digest(imprintHash, data), body(tstDer, mHash))) fail('tsImprint');
	const time = genTime(tstDer, tst[4]);

	// SignerInfo: version, sid, digestAlgorithm, [0] signedAttrs, signatureAlgorithm, signature
	const si = kids(token, signerInfos[0]);
	const hash = HASH_OID[oid(token, kids(token, si[2])[0])];
	if (!hash) fail('tsAlg');
	if (si[3].tag !== 0xa0) fail('tsFormat');
	let messageDigest = null;
	for (const attr of kids(token, si[3])) {
		const [t, values] = kids(token, attr);
		if (oid(token, t) === OID_MESSAGE_DIGEST) messageDigest = body(token, kids(token, values)[0]);
	}
	if (!messageDigest || !same(await digest(hash, tstDer), messageDigest)) fail('tsChanged');
	const signedAttrs = whole(token, si[3]).slice();
	signedAttrs[0] = 0x31; // signed as a SET OF, not as the [0] IMPLICIT stored in the token
	const alg = SIG_OID[oid(token, kids(token, si[4])[0])];
	if (!alg) fail('tsAlg', oid(token, kids(token, si[4])[0]));
	const sigHash = alg.hash || hash;
	const sigBytes = body(token, si[5]);

	let tsa = null;
	for (const der of certs) {
		let cert;
		try { cert = parseCertificate(der); } catch { continue; }
		if (cert.keyType !== alg.type) continue;
		try {
			const params = alg.type === 'rsa' ? { name: 'RSASSA-PKCS1-v1_5', hash: sigHash } : { name: 'ECDSA', namedCurve: cert.curve };
			const key = await crypto.subtle.importKey('spki', cert.spki, params, false, ['verify']);
			const ok = alg.type === 'rsa'
				? await crypto.subtle.verify(params, key, sigBytes, signedAttrs)
				: await crypto.subtle.verify({ name: 'ECDSA', hash: sigHash }, key, ecdsaRaw(sigBytes, cert.curve), signedAttrs);
			if (ok) { tsa = cert; break; }
		} catch { /* the next certificate */ }
	}
	if (!tsa) fail(certs.length ? 'tsBadSig' : 'tsNoCert');
	// RFC 3161: the TSA certificate must be meant for time-stamping (extended key usage) and valid when the token was issued
	let eku = null;
	try { eku = certInfo(tsa.der).eku; } catch { /* unreadable extensions: no usage */ }
	if (!eku || !eku.has(EKU_TIMESTAMPING)) fail('tsUsage');
	if (time < tsa.notBefore || time > tsa.notAfter) fail('tsExpired');
	return { time, tsa, fpTsa: await fingerprint(tsa.der) };
}

/* ------------------------------ document ------------------------------ */

/**
 * Adds `timestamps` to each verified signature of `result` (from verifySignatures(doc), same order):
 * [{ ok, time, tsa, fpTsa, code, arg }] for every xades:SignatureTimeStamp of that signature.
 */
export async function addTimestamps(doc, result) {
	const sigs = [...doc.getElementsByTagNameNS(DSIG, 'Signature')]
		.filter(s => !s.parentNode || s.parentNode.localName !== 'Object');
	for (let n = 0; n < sigs.length && n < result.signatures.length; n++) {
		const res = result.signatures[n];
		res.timestamps = [];
		if (!res.ok) continue;
		const sigEl = sigs[n];
		const sigValue = [...sigEl.children].find(c => c.localName === 'SignatureValue' && c.namespaceURI === DSIG);
		const stamps = [...sigEl.getElementsByTagNameNS('*', 'SignatureTimeStamp')]
			.filter(e => (e.namespaceURI || '').startsWith(XADES_NS) && e.parentNode && e.parentNode.localName === 'UnsignedSignatureProperties');
		for (const st of stamps) {
			const out = { ok: false, time: null, tsa: null, fpTsa: '', code: '', arg: '' };
			try {
				const cm = [...st.children].find(c => c.localName === 'CanonicalizationMethod');
				const alg = cm ? cm.getAttribute('Algorithm') : C14N_DEFAULT;
				if (!(alg in C14N)) fail('tsC14n', alg);
				const enc = [...st.children].find(c => c.localName === 'EncapsulatedTimeStamp');
				if (!enc) fail('tsFormat');
				const data = new TextEncoder().encode(canonicalize(sigValue, { exclusive: C14N[alg] }));
				Object.assign(out, await verifyToken(b64(enc.textContent), data), { ok: true });
			} catch (e) {
				out.code = e.code || 'tsFormat';
				out.arg = e.arg || '';
			}
			res.timestamps.push(out);
		}
	}
	return result;
}
