// Certificate checks that need nothing but what is inside the signed file (the viewer makes no network requests):
//  - the certificate chain: every certificate is signed by the next one (the certificates come from the signature's
//    KeyInfo and from xades:CertificateValues), key usage and CA flags, validity of the issuers at the time of signing;
//  - revocation: CRLs and OCSP responses embedded in the signature (xades:RevocationValues, XAdES-LT), verified against
//    the issuer certificate; the status of the signer's certificate is read from them.
// NOT checked: whether the chain ends in an authority anyone trusts (there is no list of trust anchors) and anything that
// would need a request to an OCSP responder or a CRL distribution point. The result says "not in the file", not "not revoked".
import { parseCertificate, DSIG } from './dsig.js';

const XADES_NS = 'http://uri.etsi.org/01903/';
const RSA_MIN_BITS = 2048; // the same limit as for signing (sign.js)

class PkiError extends Error {
	constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new PkiError(code); };

/* ------------------------------ DER ------------------------------ */

function el(buf, off = 0) {
	if (off + 2 > buf.length) fail('format');
	const tag = buf[off];
	let len = buf[off + 1], p = off + 2;
	if (len === 0x80) fail('format'); // BER indefinite length
	if (len & 0x80) {
		const n = len & 0x7f;
		if (n > 4) fail('format');
		len = 0;
		for (let i = 0; i < n; i++) len = len * 256 + buf[p++];
	}
	if (p + len > buf.length) fail('format');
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
	if (n.tag !== 0x06 || n.end <= n.start) fail('format');
	const b = body(buf, n);
	const parts = [Math.floor(b[0] / 40), b[0] % 40];
	let v = 0;
	for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { parts.push(v); v = 0; } }
	return parts.join('.');
}
/** INTEGER as hex without leading zero bytes (to compare serial numbers). */
const intHex = (buf, n) => [...body(buf, n)].map(b => b.toString(16).padStart(2, '0')).join('').replace(/^(00)+(?=.)/, '');
/** Content of a BIT STRING without the "unused bits" byte. */
function bits(buf, n) {
	if (n.tag !== 0x03 || n.end <= n.start) fail('format');
	return body(buf, n).subarray(1);
}
/** UTCTime / GeneralizedTime (also with fractional seconds). */
function time(buf, n) {
	const s = new TextDecoder().decode(body(buf, n));
	const m = n.tag === 0x17 ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(s) : n.tag === 0x18 ? /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:[.,]\d+)?Z$/.exec(s) : null;
	if (!m) fail('format');
	let y = +m[1];
	if (n.tag === 0x17) y += y >= 50 ? 1900 : 2000;
	return new Date(Date.UTC(y, +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const b64 = s => Uint8Array.from(atob(s.replace(/\s+/g, '')), c => c.charCodeAt(0));
const cn = subject => (/CN=([^,]+)/.exec(subject) || [, subject])[1];

/* ------------------------------ certificates ------------------------------ */

export const EKU_TIMESTAMPING = '1.3.6.1.5.5.7.3.8';
const EKU_OCSP_SIGNING = '1.3.6.1.5.5.7.3.9';

/** What parseCertificate (dsig.js) does not give: the signed part, signature, raw names, serial number and extensions. */
export function certInfo(der) {
	const [tbs, sigAlg, sigBits] = kids(der, el(der));
	const t = kids(der, tbs);
	const i = t[0].tag === 0xa0 ? 1 : 0;
	const info = {
		tbs: whole(der, tbs),
		sigAlg: oid(der, kids(der, sigAlg)[0]),
		sig: bits(der, sigBits),
		serial: intHex(der, t[i]),
		issuerDer: whole(der, t[i + 2]),
		subjectDer: whole(der, t[i + 4]),
		spkiKey: bits(der, kids(der, t[i + 5])[1]), // the public key bits (OCSP identifies the issuer by their hash)
		keyUsage: null, // Uint8Array of the key usage bits, null = no extension
		eku: null, // Set of OIDs, null = no extension
		isCA: null // true / false from basicConstraints, null = no extension
	};
	const ext = t.slice(i + 6).find(n => n.tag === 0xa3);
	if (ext) {
		for (const e of kids(der, kids(der, ext)[0])) {
			const parts = kids(der, e);
			const id = oid(der, parts[0]);
			const val = body(der, parts[parts.length - 1]); // the extension value (an OCTET STRING holding DER)
			if (id === '2.5.29.15') info.keyUsage = bits(val, el(val));
			else if (id === '2.5.29.37') info.eku = new Set(kids(val, el(val)).map(n => oid(val, n)));
			else if (id === '2.5.29.19') {
				const k = kids(val, el(val));
				info.isCA = k.length > 0 && k[0].tag === 0x01 && val[k[0].start] !== 0;
			}
		}
	}
	return info;
}
const usage = (c, bit) => !!c.keyUsage && ((c.keyUsage[bit >> 3] || 0) & (0x80 >> (bit & 7))) !== 0;
const KU_SIGNATURE = 0, KU_CONTENT_COMMITMENT = 1, KU_CERT_SIGN = 5;

/** Parsed certificate with everything the checks need, or null if it cannot be read. */
function load(der) {
	try { return { ...parseCertificate(der), ...certInfo(der) }; } catch { return null; }
}
const selfIssued = c => same(c.subjectDer, c.issuerDer);

/* ------------------------------ signatures ------------------------------ */

const SIG_OID = { // signature algorithm -> { type, hash }
	'1.2.840.113549.1.1.5': { type: 'rsa', hash: 'SHA-1' },
	'1.2.840.113549.1.1.11': { type: 'rsa', hash: 'SHA-256' },
	'1.2.840.113549.1.1.12': { type: 'rsa', hash: 'SHA-384' },
	'1.2.840.113549.1.1.13': { type: 'rsa', hash: 'SHA-512' },
	'1.2.840.10045.4.1': { type: 'ec', hash: 'SHA-1' },
	'1.2.840.10045.4.3.2': { type: 'ec', hash: 'SHA-256' },
	'1.2.840.10045.4.3.3': { type: 'ec', hash: 'SHA-384' },
	'1.2.840.10045.4.3.4': { type: 'ec', hash: 'SHA-512' }
};
const HASH_OID = { '1.3.14.3.2.26': 'SHA-1', '2.16.840.1.101.3.4.2.1': 'SHA-256', '2.16.840.1.101.3.4.2.2': 'SHA-384', '2.16.840.1.101.3.4.2.3': 'SHA-512' };

/** ECDSA-Sig-Value (DER SEQUENCE of r, s) -> the raw r||s form WebCrypto expects. */
function ecdsaRaw(sig, curve) {
	const size = { 'P-256': 32, 'P-384': 48, 'P-521': 66 }[curve];
	if (!size) fail('format');
	const [r, s] = kids(sig, el(sig));
	const out = new Uint8Array(size * 2);
	for (const [i, n] of [[0, r], [1, s]]) {
		let b = body(sig, n);
		while (b.length > size && b[0] === 0) b = b.subarray(1);
		if (b.length > size) fail('format');
		out.set(b, i * size + size - b.length);
	}
	return out;
}

/** Does `sig` over `data` verify with the key of the certificate `signer`? true / false, null = unsupported algorithm. */
async function verifyWith(signer, algOid, data, sig) {
	const a = SIG_OID[algOid];
	if (!a) return null;
	if (a.type !== signer.keyType) return false;
	try {
		if (a.type === 'rsa') {
			const key = await crypto.subtle.importKey('spki', signer.spki, { name: 'RSASSA-PKCS1-v1_5', hash: a.hash }, false, ['verify']);
			return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, data);
		}
		const key = await crypto.subtle.importKey('spki', signer.spki, { name: 'ECDSA', namedCurve: signer.curve }, false, ['verify']);
		return await crypto.subtle.verify({ name: 'ECDSA', hash: a.hash }, key, ecdsaRaw(sig, signer.curve), data);
	} catch { return false; }
}

/* ------------------------------ chain ------------------------------ */

/**
 * Follows the chain from the signer's certificate through `pool` (certificates found in the file; their order and
 * duplicates do not matter). `at` = the time to judge validity at (time-stamp, claimed signing time, or now).
 * Returns { names, state, problems: [{ code, arg }], issuer, certs }:
 *   state  complete   every link verified, ends with a self-signed root (which is NOT compared with any trusted list)
 *          self       the signer's certificate is self-signed
 *          partial    the issuer's certificate is not in the file (`issuer` = its name), the rest cannot be followed
 *          unchecked  a link uses a signature algorithm this code cannot check
 *          broken     a certificate with the issuer's name is in the file, but did not issue this one (see problems)
 *   problems   chainLink (a signature does not match), chainUsage, chainCa, chainExpired
 */
export async function checkChain(signerDer, pool, at) {
	const first = load(signerDer);
	if (!first) fail('format');
	const certs = pool.map(load).filter(Boolean);
	const chain = [first];
	const problems = [];
	let state = 'partial', issuer = '';
	if (first.keyUsage && !usage(first, KU_SIGNATURE) && !usage(first, KU_CONTENT_COMMITMENT)) problems.push({ code: 'chainUsage', arg: cn(first.subject) });

	for (let cur = first; ;) {
		if (selfIssued(cur)) {
			const ok = await verifyWith(cur, cur.sigAlg, cur.tbs, cur.sig);
			if (ok === false) problems.push({ code: 'chainLink', arg: cn(cur.subject) });
			state = ok === null ? 'unchecked' : chain.length === 1 ? 'self' : 'complete';
			break;
		}
		const cands = certs.filter(c => !chain.includes(c) && same(c.subjectDer, cur.issuerDer));
		if (!cands.length) { state = 'partial'; issuer = cn(cur.issuer); break; }
		let next = null, unsupported = false;
		for (const c of cands) {
			const ok = await verifyWith(c, cur.sigAlg, cur.tbs, cur.sig);
			if (ok) { next = c; break; }
			if (ok === null) unsupported = true;
		}
		if (!next) {
			if (unsupported) state = 'unchecked';
			else { problems.push({ code: 'chainLink', arg: cn(cur.subject) }); state = 'broken'; }
			break;
		}
		chain.push(next);
		cur = next;
		if (chain.length > 10) break; // a loop or an absurdly long chain
	}
	const when = at || new Date();
	for (const c of chain.slice(1)) {
		const ca = c.isCA === true || (c.isCA === null && selfIssued(c)); // an old v1 root has no basicConstraints
		if (!ca || (c.keyUsage && !usage(c, KU_CERT_SIGN))) problems.push({ code: 'chainCa', arg: cn(c.subject) });
		if (when < c.notBefore || when > c.notAfter) problems.push({ code: 'chainExpired', arg: cn(c.subject) });
	}
	return { names: chain.map(c => cn(c.subject)), state, problems, issuer, certs: chain, pool: certs };
}

/* ------------------------------ revocation ------------------------------ */

function parseCrl(der) {
	const [tbs, sigAlg, sigBits] = kids(der, el(der));
	const t = kids(der, tbs);
	let i = t[0].tag === 0x02 ? 1 : 0; // optional version
	i++; // the signature algorithm
	const crl = { tbs: whole(der, tbs), sigAlg: oid(der, kids(der, sigAlg)[0]), sig: bits(der, sigBits), issuerDer: whole(der, t[i++]), revoked: new Map() };
	crl.thisUpdate = time(der, t[i++]);
	if (t[i] && (t[i].tag === 0x17 || t[i].tag === 0x18)) crl.nextUpdate = time(der, t[i++]);
	if (t[i] && t[i].tag === 0x30) for (const r of kids(der, t[i])) { const k = kids(der, r); crl.revoked.set(intHex(der, k[0]), time(der, k[1])); }
	return crl;
}

function parseOcsp(der) {
	const k = kids(der, el(der));
	if (k[0].tag !== 0x0a || der[k[0].start] !== 0 || !k[1]) fail('format'); // only "successful" responses carry data
	const rb = kids(der, kids(der, k[1])[0]);
	if (oid(der, rb[0]) !== '1.3.6.1.5.5.7.48.1.1') fail('format'); // id-pkix-ocsp-basic
	const basic = body(der, rb[1]).slice();
	const bk = kids(basic, el(basic));
	const tk = kids(basic, bk[0]);
	let j = tk[0].tag === 0xa0 ? 1 : 0; // optional version
	j++; // responderID
	const out = { tbs: whole(basic, bk[0]).slice(), producedAt: time(basic, tk[j++]), responses: [] };
	for (const sr of kids(basic, tk[j])) {
		const s = kids(basic, sr);
		const cid = kids(basic, s[0]);
		const st = s[1];
		out.responses.push({
			hash: HASH_OID[oid(basic, kids(basic, cid[0])[0])],
			nameHash: body(basic, cid[1]).slice(),
			keyHash: body(basic, cid[2]).slice(),
			serial: intHex(basic, cid[3]),
			status: st.tag === 0x80 ? 'good' : st.tag === 0xa1 ? 'revoked' : 'unknown',
			revokedAt: st.tag === 0xa1 ? time(basic, kids(basic, st)[0]) : null,
			thisUpdate: time(basic, s[2])
		});
	}
	out.sigAlg = oid(basic, kids(basic, bk[1])[0]);
	out.sig = bits(basic, bk[2]).slice();
	out.certs = bk[3] && bk[3].tag === 0xa0 ? kids(basic, kids(basic, bk[3])[0]).map(c => whole(basic, c).slice()) : [];
	return out;
}

/** Can `c` sign OCSP responses for `issuer`: the issuer itself, or a certificate it issued with the OCSPSigning usage. */
async function ocspSigners(resp, issuer) {
	const out = [issuer];
	for (const der of resp.certs) {
		const c = load(der);
		if (!c || !c.eku || !c.eku.has(EKU_OCSP_SIGNING)) continue;
		if (same(c.issuerDer, issuer.subjectDer) && await verifyWith(issuer, c.sigAlg, c.tbs, c.sig)) out.push(c);
	}
	return out;
}

/**
 * Status of one certificate from the embedded evidence: { status: 'good' | 'revoked' | 'bad', src: 'CRL' | 'OCSP', time,
 * code } or null when there is no evidence about it. `time` = when the information was produced (revoked: when it was revoked).
 */
async function statusOf(cert, issuer, crls, ocsps) {
	const found = [];
	let invalid = null;
	for (const o of ocsps) {
		for (const r of o.responses) {
			if (r.serial !== cert.serial || !r.hash) continue;
			if (!issuer) { invalid = invalid || 'revNoIssuer'; continue; }
			const h = async d => new Uint8Array(await crypto.subtle.digest(r.hash, d));
			if (!same(await h(cert.issuerDer), r.nameHash) || !same(await h(issuer.spkiKey), r.keyHash)) continue; // another issuer's serial number
			let ok = false;
			for (const signer of await ocspSigners(o, issuer)) if (await verifyWith(signer, o.sigAlg, o.tbs, o.sig)) { ok = true; break; }
			if (!ok) { invalid = invalid || 'revSig'; continue; }
			if (r.status === 'good') found.push({ status: 'good', src: 'OCSP', time: r.thisUpdate });
			else if (r.status === 'revoked') found.push({ status: 'revoked', src: 'OCSP', time: r.revokedAt });
		}
	}
	for (const c of crls) {
		if (!same(c.issuerDer, cert.issuerDer)) continue;
		if (!issuer) { invalid = invalid || 'revNoIssuer'; continue; }
		if (!await verifyWith(issuer, c.sigAlg, c.tbs, c.sig)) { invalid = invalid || 'revSig'; continue; }
		const at = c.revoked.get(cert.serial);
		found.push(at ? { status: 'revoked', src: 'CRL', time: at } : { status: 'good', src: 'CRL', time: c.thisUpdate });
	}
	const revoked = found.find(f => f.status === 'revoked');
	if (revoked) return revoked;
	if (found.length) return found.sort((a, b) => b.time - a.time)[0]; // the freshest "good"
	return invalid ? { status: 'bad', code: invalid } : null;
}

/**
 * Revocation state of the chain from the CRLs / OCSP responses (DER bytes) in the file.
 * Returns { state: 'none' | 'good' | 'old' | 'revoked' | 'bad', src, time, code, who }:
 *   none     no information about the signer's certificate in the file (nothing was checked)
 *   good     not revoked according to a verified response / list produced at `time`
 *   old      the same, but the information is older than the signature (`at`): it cannot exclude a later revocation
 *   revoked  the signer's certificate (or an issuer in the chain, `who`) is revoked (`time` = when)
 *   bad      evidence exists but cannot be verified (`code`: revSig, revNoIssuer, revFormat)
 */
export async function checkRevocation(chainRes, crlDers, ocspDers, at) {
	const crls = [], ocsps = [];
	let broken = false;
	for (const d of crlDers) { try { crls.push(parseCrl(d)); } catch { broken = true; } }
	for (const d of ocspDers) { try { ocsps.push(parseOcsp(d)); } catch { broken = true; } }
	const chain = chainRes.certs;
	const results = [];
	for (let i = 0; i < chain.length; i++) {
		if (i > 0 && selfIssued(chain[i])) { results.push(null); continue; } // nobody revokes a root
		const issuer = chain[i + 1] || (selfIssued(chain[i]) ? chain[i] : null);
		results.push(await statusOf(chain[i], issuer, crls, ocsps));
	}
	const rev = results.findIndex(r => r && r.status === 'revoked');
	if (rev >= 0) return { state: 'revoked', src: results[rev].src, time: results[rev].time, who: cn(chain[rev].subject) };
	const leaf = results[0];
	if (!leaf) return broken ? { state: 'bad', code: 'revFormat' } : { state: 'none' };
	if (leaf.status === 'bad') return { state: 'bad', code: leaf.code };
	return { state: at && leaf.time < at ? 'old' : 'good', src: leaf.src, time: leaf.time };
}

/* ------------------------------ document ------------------------------ */

const xadesAll = (sigEl, name) => [...sigEl.getElementsByTagNameNS('*', name)].filter(e => (e.namespaceURI || '').startsWith(XADES_NS));

/**
 * Adds `chain` and `revocation` to each verified signature of `result` (from verifySignatures(doc), after addTimestamps).
 * Both stay null when the check itself could not run (e.g. unreadable certificate data). `shortKey` = the size in bits of
 * an RSA key that is too short to be secure, otherwise 0.
 */
export async function addPki(doc, result) {
	const sigs = [...doc.getElementsByTagNameNS(DSIG, 'Signature')]
		.filter(s => !s.parentNode || s.parentNode.localName !== 'Object');
	for (let n = 0; n < sigs.length && n < result.signatures.length; n++) {
		const res = result.signatures[n];
		res.chain = res.revocation = null;
		res.shortKey = 0;
		if (!res.ok || !res.signer) continue;
		if (res.signer.keyType === 'rsa') {
			try {
				const key = await crypto.subtle.importKey('spki', res.signer.spki, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
				if (key.algorithm.modulusLength < RSA_MIN_BITS) res.shortKey = key.algorithm.modulusLength;
			} catch (e) { console.warn('pki', e); }
		}
		const sigEl = sigs[n];
		const decode = els => els.map(e => { try { return b64(e.textContent); } catch { return null; } }).filter(Boolean);
		const pool = [...decode([...sigEl.getElementsByTagNameNS(DSIG, 'X509Certificate')]), ...decode(xadesAll(sigEl, 'EncapsulatedX509Certificate'))];
		const proved = (res.timestamps || []).find(t => t.ok);
		// The later of both times: anyone can add a time-stamp of their own authority to a signature (the TSA is not checked
		// against a CA), so an earlier one must not make old revocation data look fresh enough.
		const times = [proved && proved.time, res.signingTime].filter(Boolean);
		const at = times.length ? new Date(Math.max(...times)) : null;
		try {
			res.chain = await checkChain(res.signer.der, pool, at);
			res.revocation = await checkRevocation(res.chain, decode(xadesAll(sigEl, 'EncapsulatedCRLValue')), decode(xadesAll(sigEl, 'EncapsulatedOCSPValue')), at);
		} catch (e) { console.warn('pki', e); }
	}
	return result;
}
