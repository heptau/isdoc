// Reading certificate and key files for signing, and creating a self-signed certificate, with WebCrypto only.
//
// - PEM: CERTIFICATE, PRIVATE KEY (PKCS#8), RSA PRIVATE KEY (PKCS#1), EC PRIVATE KEY (SEC1) and ENCRYPTED PRIVATE KEY
//   (PKCS#8 encrypted with PBES2: PBKDF2 + AES-CBC, the OpenSSL default since 1.1).
// - DER: a certificate (.cer/.der) or PKCS#12 (.p12/.pfx) whose parts are encrypted with PBES2 (OpenSSL 3 default,
//   Windows "AES256-SHA256"). Legacy PKCS#12 encryption (3DES, RC2) and legacy encrypted PEM (Proc-Type) are not
//   available in WebCrypto: the error asks the user to convert the file with openssl.
// The PKCS#12 MAC is not checked: a wrong password fails the decryption, and the key is matched to the certificate
// by a test signature afterwards anyway.
//
// The password is only passed to PBKDF2; it is never stored or logged.

/** Error with a dictionary key (`ui_` + key); the same shape as SignError in sign.js. */
export class KeyFileError extends Error {
	constructor(key) { super(key); this.key = key; this.vars = {}; }
}
const fail = (key) => { throw new KeyFileError(key); };

/* ------------------------------ DER ------------------------------ */

/** One DER element at `off`: { tag, start (of the content), end }. Indefinite lengths (BER) are not supported. */
function el(buf, off = 0) {
	if (off + 2 > buf.length) fail('sign_p12');
	const tag = buf[off];
	let len = buf[off + 1], p = off + 2;
	if (len === 0x80) fail('sign_p12');
	if (len & 0x80) {
		const n = len & 0x7f;
		len = 0;
		for (let i = 0; i < n; i++) len = len * 256 + buf[p++];
	}
	if (p + len > buf.length) fail('sign_p12');
	return { tag, start: p, end: p + len, hdr: off };
}
function kids(buf, n) {
	const out = [];
	for (let p = n.start; p < n.end;) { const c = el(buf, p); out.push(c); p = c.end; }
	return out;
}
const body = (buf, n) => buf.subarray(n.start, n.end);
const whole = (buf, n) => buf.subarray(n.hdr, n.end);
function oid(buf, n) {
	const b = body(buf, n);
	const parts = [Math.floor(b[0] / 40), b[0] % 40];
	let v = 0;
	for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { parts.push(v); v = 0; } }
	return parts.join('.');
}
const int = (buf, n) => body(buf, n).reduce((v, b) => v * 256 + b, 0);
/** Content of an OCTET STRING, also a constructed one (concatenated parts). */
function octets(buf, n) {
	if (!(n.tag & 0x20)) return body(buf, n);
	const parts = kids(buf, n).map((k) => octets(buf, k));
	const r = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
	let o = 0;
	for (const p of parts) { r.set(p, o); o += p.length; }
	return r;
}

function tlv(tag, ...parts) {
	const len = parts.reduce((n, p) => n + p.length, 0);
	const head = len < 128 ? [tag, len] : len < 256 ? [tag, 0x81, len] : len < 65536 ? [tag, 0x82, len >> 8, len & 255] : [tag, 0x83, len >> 16, (len >> 8) & 255, len & 255];
	const r = new Uint8Array(head.length + len);
	r.set(head);
	let o = head.length;
	for (const p of parts) { r.set(p, o); o += p.length; }
	return r;
}
function oidBytes(s) {
	const p = s.split('.').map(Number);
	const out = [p[0] * 40 + p[1]];
	for (const v of p.slice(2)) {
		const b = [v & 0x7f];
		for (let x = Math.floor(v / 128); x; x = Math.floor(x / 128)) b.unshift((x & 0x7f) | 0x80);
		out.push(...b);
	}
	return tlv(0x06, Uint8Array.from(out));
}
/** Unsigned big-endian integer bytes as a DER INTEGER (leading zeros trimmed, 0x00 added when the top bit is set). */
function uint(b) {
	let i = 0;
	while (i < b.length - 1 && b[i] === 0) i++;
	b = b.subarray(i);
	return tlv(0x02, b[0] & 0x80 ? Uint8Array.of(0, ...b) : b);
}

/* ------------------------------ PBES2 ------------------------------ */

const PBES2 = '1.2.840.113549.1.5.13';
const PBKDF2 = '1.2.840.113549.1.5.12';
const PRF = { '1.2.840.113549.2.7': 'SHA-1', '1.2.840.113549.2.9': 'SHA-256', '1.2.840.113549.2.10': 'SHA-384', '1.2.840.113549.2.11': 'SHA-512' };
const AES = { '2.16.840.1.101.3.4.1.2': 128, '2.16.840.1.101.3.4.1.22': 192, '2.16.840.1.101.3.4.1.42': 256 };

/** Decrypts data encrypted with the algorithm `alg` (an AlgorithmIdentifier element). Only PBES2 with PBKDF2 + AES-CBC. */
async function pbes2(buf, alg, data, password) {
	const [algOid, params] = kids(buf, alg);
	if (oid(buf, algOid) !== PBES2) fail('sign_encrypted');
	const [kdf, enc] = kids(buf, params);
	const [kdfOid, kdfParams] = kids(buf, kdf);
	if (oid(buf, kdfOid) !== PBKDF2) fail('sign_encrypted');
	const kp = kids(buf, kdfParams);
	const salt = body(buf, kp[0]);
	const iterations = int(buf, kp[1]);
	if (!(iterations > 0 && iterations <= 10_000_000)) fail('sign_encrypted'); // a crafted file must not hang the page in PBKDF2
	const prfEl = kp.slice(2).find((k) => k.tag === 0x30);
	const hash = prfEl ? PRF[oid(buf, kids(buf, prfEl)[0])] : 'SHA-1';
	const [encOid, iv] = kids(buf, enc);
	const bits = AES[oid(buf, encOid)];
	if (!hash || !bits || iv.tag !== 0x04) fail('sign_encrypted');
	try {
		// no password given yet: try an empty one (files exported without a password), then ask
		const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password ?? ''), 'PBKDF2', false, ['deriveKey']);
		const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash }, base, { name: 'AES-CBC', length: bits }, false, ['decrypt']);
		return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: body(buf, iv) }, key, data));
	} catch {
		fail(password == null ? 'sign_password' : 'sign_badpassword'); // AES-192 is not in every browser either; it reads as a wrong password
	}
}

/** EncryptedPrivateKeyInfo (DER) -> PrivateKeyInfo (PKCS#8 DER). */
async function decryptPkcs8(der, password) {
	const [alg, data] = kids(der, el(der));
	const plain = await pbes2(der, alg, body(der, data), password);
	try { if (el(plain).tag !== 0x30) throw 0; } catch { fail(password == null ? 'sign_password' : 'sign_badpassword'); }
	return plain;
}

/* ------------------------------ PKCS#12 ------------------------------ */

const P7_DATA = '1.2.840.113549.1.7.1';
const P7_ENCRYPTED = '1.2.840.113549.1.7.6';
const BAG_KEY = '1.2.840.113549.1.12.10.1.1';
const BAG_SHROUDED = '1.2.840.113549.1.12.10.1.2';
const BAG_CERT = '1.2.840.113549.1.12.10.1.3';
const CERT_X509 = '1.2.840.113549.1.9.22.1';

/** Is it a PKCS#12 file (PFX: SEQUENCE { INTEGER 3, ContentInfo, ... })? */
function isPfx(buf) {
	try {
		const k = kids(buf, el(buf));
		return k[0].tag === 0x02 && int(buf, k[0]) === 3 && k[1].tag === 0x30;
	} catch { return false; }
}

async function readPfx(buf, password, out) {
	const [, authSafe] = kids(buf, el(buf));
	const [ctype, wrapped] = kids(buf, authSafe);
	if (oid(buf, ctype) !== P7_DATA) fail('sign_p12');
	const safe = octets(buf, kids(buf, wrapped)[0]);
	for (const ci of kids(safe, el(safe))) {
		const [t, content] = kids(safe, ci);
		let contents;
		if (oid(safe, t) === P7_DATA) contents = octets(safe, kids(safe, content)[0]);
		else if (oid(safe, t) === P7_ENCRYPTED) {
			const encData = kids(safe, kids(safe, content)[0]); // EncryptedData { version, EncryptedContentInfo }
			const [, alg, encrypted] = kids(safe, encData[1]);
			contents = await pbes2(safe, alg, octets(safe, encrypted), password);
		} else continue;
		for (const bag of kids(contents, el(contents))) {
			const [id, value] = kids(contents, bag);
			const v = kids(contents, value)[0];
			const type = oid(contents, id);
			if (type === BAG_KEY) out.keys.push({ kind: 'pkcs8', der: whole(contents, v).slice() });
			else if (type === BAG_SHROUDED) out.keys.push({ kind: 'pkcs8', der: await decryptPkcs8(whole(contents, v).slice(), password) });
			else if (type === BAG_CERT) {
				const [certType, certVal] = kids(contents, v);
				if (oid(contents, certType) === CERT_X509) out.certs.push(octets(contents, kids(contents, certVal)[0]).slice());
			}
		}
	}
}

/* ------------------------------ input files ------------------------------ */

const b64ToBytes = (s) => Uint8Array.from(atob(s.replace(/\s+/g, '')), (c) => c.charCodeAt(0));

/**
 * Reads certificate and key files: each input is PEM text (string) or file bytes (Uint8Array; PEM, DER certificate or
 * PKCS#12). Returns { certs: [DER], keys: [{ kind: 'pkcs8' | 'rsa' | 'ec', der }], encrypted } where 'rsa' is PKCS#1
 * and 'ec' SEC1 (wrapped to PKCS#8 by the caller, which knows the curve). Without a password (null/undefined) an
 * empty one is tried; if that fails, throws 'sign_password' (ask the user), with a wrong one 'sign_badpassword'.
 */
export async function readKeyFiles(inputs, password) {
	const out = { certs: [], keys: [], encrypted: false };
	for (let input of inputs) {
		if (input instanceof Uint8Array) {
			const head = new TextDecoder('latin1').decode(input.subarray(0, 4096));
			if (head.includes('-----BEGIN ')) input = new TextDecoder().decode(input);
			else if (isPfx(input)) { out.encrypted = true; await readPfx(input, password, out); continue; }
			else { out.certs.push(input); continue; } // a DER certificate; parsed (and refused if it is not one) by the caller
		}
		for (const m of String(input).matchAll(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g)) {
			const [, type, text] = m;
			if (/Proc-Type:\s*4,ENCRYPTED/i.test(text)) fail('sign_encrypted'); // legacy OpenSSL encryption (MD5 key derivation)
			if (type === 'CERTIFICATE' || type === 'TRUSTED CERTIFICATE') out.certs.push(b64ToBytes(text));
			else if (type === 'PRIVATE KEY') out.keys.push({ kind: 'pkcs8', der: b64ToBytes(text) });
			else if (type === 'RSA PRIVATE KEY') out.keys.push({ kind: 'rsa', der: b64ToBytes(text) });
			else if (type === 'EC PRIVATE KEY') out.keys.push({ kind: 'ec', der: b64ToBytes(text) });
			else if (type === 'ENCRYPTED PRIVATE KEY') { out.encrypted = true; out.keys.push({ kind: 'pkcs8', der: await decryptPkcs8(b64ToBytes(text), password) }); }
		}
	}
	return out;
}

/* ------------------------------ self-signed certificate ------------------------------ */

const OID_CN = '2.5.4.3';
const OID_KEY_USAGE = '2.5.29.15';
const OID_ECDSA_SHA384 = '1.2.840.10045.4.3.3';

function time(d) {
	const p = (n) => String(n).padStart(2, '0');
	const y = d.getUTCFullYear();
	const s = p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z';
	return y < 2050 ? tlv(0x17, new TextEncoder().encode(String(y).slice(2) + s)) : tlv(0x18, new TextEncoder().encode(y + s));
}

/**
 * Creates a self-signed X.509 v3 certificate (DER) for an ECDSA P-384 key pair: subject = issuer = CN=name, key usage
 * digitalSignature + nonRepudiation, signed with ECDSA-SHA384. The private key may be non-extractable.
 */
export async function selfSignedCertificate(name, keyPair, years = 5) {
	const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
	const serial = crypto.getRandomValues(new Uint8Array(16));
	serial[0] = (serial[0] & 0x7f) | 0x40; // positive and non-zero
	const dn = tlv(0x30, tlv(0x31, tlv(0x30, oidBytes(OID_CN), tlv(0x0c, new TextEncoder().encode(name)))));
	const from = new Date();
	from.setUTCSeconds(0, 0);
	const to = new Date(from);
	to.setUTCFullYear(to.getUTCFullYear() + years);
	const sigAlg = tlv(0x30, oidBytes(OID_ECDSA_SHA384));
	const keyUsage = tlv(0x30, oidBytes(OID_KEY_USAGE), Uint8Array.of(0x01, 0x01, 0xff), tlv(0x04, Uint8Array.of(0x03, 0x02, 0x06, 0xc0)));
	const tbs = tlv(0x30,
		tlv(0xa0, Uint8Array.of(0x02, 0x01, 0x02)), // version 3
		tlv(0x02, serial), sigAlg, dn, tlv(0x30, time(from), time(to)), dn, spki,
		tlv(0xa3, tlv(0x30, keyUsage)));
	const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-384' }, keyPair.privateKey, tbs));
	const half = raw.length / 2;
	const sig = tlv(0x30, uint(raw.subarray(0, half)), uint(raw.subarray(half)));
	return tlv(0x30, tbs, sigAlg, tlv(0x03, Uint8Array.of(0), sig));
}
