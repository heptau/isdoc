// Signing of ISDOC XML (enveloped XMLDSig, as this viewer verifies it) with a certificate and private key the user
// added in the Sign dialog. Everything runs in the browser (WebCrypto); the key never leaves it: it is imported as a
// non-extractable CryptoKey and kept in IndexedDB; the key files (PEM, PKCS#12) and their password are not stored.
// A key can also be generated right in the browser (generateCertificate), then it never exists as a file.
//
// Compatible with the UOL client (https://github.com/heptau/uol, client/js/sign.js): same record format, same
// signature layout. Errors carry an i18n key (SignError.key, texts `ui_sign_*`), the app translates them.
//
// The signature protects against accidental changes of the file (the viewer shows "signature is valid -- the
// document has not been altered"); the certificate is not checked against a CA, a self-signed one is fine.
import { DSIG, canonicalize, parseCertificate, verifySignatures } from './dsig.js';
import { readKeyFiles, selfSignedCertificate } from './keyfile.js';

const EXC_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const ENVELOPED = `${DSIG}enveloped-signature`;
// algorithm URIs (RFC 6931) by WebCrypto hash
const DIGEST_URI = {
	'SHA-256': 'http://www.w3.org/2001/04/xmlenc#sha256',
	'SHA-384': 'http://www.w3.org/2001/04/xmldsig-more#sha384',
	'SHA-512': 'http://www.w3.org/2001/04/xmlenc#sha512',
};
const SIG_URI = {
	rsa: { 'SHA-256': 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', 'SHA-384': 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384' },
	ec: {
		'SHA-256': 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256',
		'SHA-384': 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384',
		'SHA-512': 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512',
	},
};
const CURVE_HASH = { 'P-256': 'SHA-256', 'P-384': 'SHA-384', 'P-521': 'SHA-512' };
const RSA_MIN_BITS = 2048; // shorter keys are refused
export const RSA_GOOD_BITS = 3072; // shorter keys still work, the dialog recommends a longer one
const XADES = 'http://uri.etsi.org/01903/v1.3.2#';
const XADES_PROPS_TYPE = 'http://uri.etsi.org/01903#SignedProperties';

const ACTIVE = 'uol.sign.active';
const DB = 'uol-sign';
const STORE = 'certs';

/** Error with a dictionary key (without the `ui_` prefix). */
export class SignError extends Error {
	constructor(key) { super(key); this.key = key; this.vars = {}; }
}
const fail = key => { throw new SignError(key); };

/* ------------------------------ stored certificates ------------------------------ */

function open() {
	return new Promise((resolve, reject) => {
		if (!globalThis.indexedDB) { reject(new SignError('sign_storage')); return; }
		const rq = indexedDB.open(DB, 1);
		rq.onupgradeneeded = () => rq.result.createObjectStore(STORE, { keyPath: 'id' });
		rq.onsuccess = () => resolve(rq.result);
		rq.onerror = () => reject(new SignError('sign_storage'));
	});
}

async function tx(mode, fn) {
	const db = await open();
	try {
		return await new Promise((resolve, reject) => {
			const rq = fn(db.transaction(STORE, mode).objectStore(STORE));
			rq.onsuccess = () => resolve(rq.result);
			rq.onerror = () => reject(new SignError('sign_storage'));
		});
	} finally { db.close(); }
}

/** Stored certificates (with their keys), the newest last. */
export async function listCertificates() {
	return (await tx('readonly', (s) => s.getAll())).sort((a, b) => a.added - b.added);
}

export async function removeCertificate(id) {
	await tx('readwrite', (s) => s.delete(id));
	if (activeId() === id) setActiveId('');
}

/** The id of the certificate XML is signed with, '' = do not sign. */
export function activeId() { try { return localStorage.getItem(ACTIVE) || ''; } catch { return ''; } }
export function setActiveId(id) {
	try { if (id) localStorage.setItem(ACTIVE, id); else localStorage.removeItem(ACTIVE); } catch { /* storage unavailable */ }
	document.dispatchEvent(new CustomEvent('uol:signing-changed'));
}

/** The certificate to sign with, or null (signing off, certificate removed, storage unavailable). */
export async function activeCertificate() {
	const id = activeId();
	if (!id) return null;
	try { return (await tx('readonly', (s) => s.get(id))) || null; } catch { return null; }
}

/* ------------------------------ PEM / DER ------------------------------ */

const bytesToB64 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };

function tlv(tag, ...parts) {
	const len = parts.reduce((n, p) => n + p.length, 0);
	const head = len < 128 ? [tag, len] : len < 256 ? [tag, 0x81, len] : len < 65536 ? [tag, 0x82, len >> 8, len & 255] : [tag, 0x83, len >> 16, (len >> 8) & 255, len & 255];
	const r = new Uint8Array(head.length + len);
	r.set(head);
	let o = head.length;
	for (const p of parts) { r.set(p, o); o += p.length; }
	return r;
}
const OID_RSA = Uint8Array.of(0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01);
const OID_EC = Uint8Array.of(0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01);
const OID_CURVE = {
	'P-256': Uint8Array.of(0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07),
	'P-384': Uint8Array.of(0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22),
	'P-521': Uint8Array.of(0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x23),
};

/** Private keys as PKCS#8 DER: PKCS#8 as it is, PKCS#1 (RSA) and SEC1 (EC, needs the curve) wrapped. */
function privateKeys(keys, curve) {
	const out = [];
	for (const k of keys) {
		if (k.kind === 'pkcs8') out.push(k.der);
		else if (k.kind === 'rsa') out.push(tlv(0x30, Uint8Array.of(0x02, 0x01, 0x00), tlv(0x30, OID_RSA, Uint8Array.of(0x05, 0x00)), tlv(0x04, k.der)));
		else if (k.kind === 'ec' && OID_CURVE[curve]) out.push(tlv(0x30, Uint8Array.of(0x02, 0x01, 0x00), tlv(0x30, OID_EC, OID_CURVE[curve]), tlv(0x04, k.der)));
	}
	return out;
}

/**
 * The hash used for signing: ECDSA by the curve (P-256 -> SHA-256, P-384 -> SHA-384, P-521 -> SHA-512), RSA by the key
 * size (3072 bits and more -> SHA-384, otherwise SHA-256). For RSA the hash is bound to the imported key, so a stored
 * key keeps the hash it was imported with (keys stored by older versions: SHA-256).
 */
const rsaHash = (bits) => (bits >= RSA_GOOD_BITS ? 'SHA-384' : 'SHA-256');
const hashOf = (rec) => (rec.keyType === 'rsa' ? rec.key?.algorithm?.hash?.name || 'SHA-256' : CURVE_HASH[rec.curve] || 'SHA-256');
const algo = (cert, hash) => (cert.keyType === 'rsa' ? { name: 'RSASSA-PKCS1-v1_5', hash } : { name: 'ECDSA', namedCurve: cert.curve });
const signAlgo = (cert, hash) => (cert.keyType === 'rsa' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash });

/** Key and signature algorithm of a stored certificate, e.g. { key: 'RSA 2048', sig: 'RSA-SHA256', bits: 2048 }. */
export function keyInfo(rec) {
	const hash = hashOf(rec);
	const bits = rec.keyType === 'rsa' ? rec.key?.algorithm?.modulusLength || 0 : 0;
	return {
		key: rec.keyType === 'rsa' ? 'RSA' + (bits ? ' ' + bits : '') : 'EC ' + rec.curve,
		sig: (rec.keyType === 'rsa' ? 'RSA-' : 'ECDSA-') + hash.replace('-', ''),
		bits,
	};
}

/**
* Adds a certificate from files: PEM text (certificate, optionally its chain, and the private key, also encrypted with
* PBES2), a DER certificate or PKCS#12 (.p12/.pfx); in one or several files. Each input is a string (PEM) or the file
* bytes (Uint8Array). `password` opens encrypted keys / PKCS#12 (without it an empty password is tried, then the error
* 'sign_password' asks for one). Returns the stored record. Throws a readable error when something is missing or the
* key does not belong to the certificate.
*/
export async function addCertificate(inputs, name = '', password) {
	let files;
	try { files = await readKeyFiles(inputs, password); } catch (e) { fail(e.key || 'sign_certificate'); }
	const certs = [];
	for (const der of files.certs) {
		try { certs.push({ der, info: parseCertificate(der) }); } catch { fail('sign_certificate'); }
	}
	if (!certs.length) fail('sign_nocert');
	if (!files.keys.length) fail('sign_nokey');

	// the signer is the certificate the private key belongs to; the other ones are its chain
	const probe = new TextEncoder().encode('uol');
	let short = false;
	for (const c of certs) {
		if (c.info.keyType !== 'rsa' && c.info.keyType !== 'ec') continue;
		let hash = CURVE_HASH[c.info.curve];
		if (c.info.keyType === 'rsa') {
			let bits = 0;
			try { bits = (await crypto.subtle.importKey('spki', c.info.spki, algo(c.info, 'SHA-256'), false, ['verify'])).algorithm.modulusLength; } catch { continue; }
			hash = rsaHash(bits);
			if (bits < RSA_MIN_BITS) { short = true; continue; }
		} else if (!hash) continue;
		for (const pkcs8 of privateKeys(files.keys, c.info.curve)) {
			let key;
			try { key = await crypto.subtle.importKey('pkcs8', pkcs8, algo(c.info, hash), false, ['sign']); } catch { continue; }
			try {
				const pub = await crypto.subtle.importKey('spki', c.info.spki, algo(c.info, hash), false, ['verify']);
				const sig = await crypto.subtle.sign(signAlgo(c.info, hash), key, probe);
				if (!await crypto.subtle.verify(signAlgo(c.info, hash), pub, sig, probe)) continue;
			} catch { continue; }
			// the other certificates are its chain and go into the signature with it
			return store(c, certs.filter((x) => x !== c), key, name);
		}
	}
	fail(short ? 'sign_shortkey' : 'sign_mismatch');
}

async function store(c, chain, key, name) {
	const rec = {
		id: crypto.randomUUID(),
		name: name || /CN=([^,]+)/.exec(c.info.subject)?.[1] || c.info.subject,
		subject: c.info.subject, issuer: c.info.issuer, notBefore: c.info.notBefore, notAfter: c.info.notAfter,
		keyType: c.info.keyType, curve: c.info.curve,
		certs: [c, ...chain].map((x) => bytesToB64(x.der)),
		key, added: Date.now(),
	};
	await tx('readwrite', (s) => s.put(rec));
	return rec;
}

/**
 * Creates a new ECDSA P-384 key directly in this browser (non-extractable: it never exists as a file and cannot be
 * exported or backed up) with a self-signed certificate for `name`, and stores it. Returns the stored record.
 */
export async function generateCertificate(name) {
	name = String(name || '').trim();
	if (!name) fail('sign_genname');
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign', 'verify']);
	const der = await selfSignedCertificate(name, pair);
	return store({ der, info: parseCertificate(der) }, [], pair.privateKey, name);
}

/* ------------------------------ signing ------------------------------ */

/**
 * Removes the existing XMLDSig signature(s) from the XML text (spliced out of the original text, the rest stays as it is),
 * so the document can be signed again. Throws when a signature remains afterwards (e.g. an unusual layout).
 */
export function stripSignatures(xml) {
	// Only elements in the XMLDSig namespace are removed (a same-named element of another vocabulary stays). The namespace is
	// found from the element's own xmlns declaration or, for a prefix, from a declaration anywhere in the text.
	const declares = (attrs, prefix) => new RegExp('\\sxmlns' + (prefix ? ':' + prefix.slice(0, -1).replace(/\./g, '\\.') : '') + '\\s*=\\s*["\']' + DSIG.replace(/[.]/g, '\\.') + '["\']').test(attrs);
	const out = xml.replace(/[ \t]*<((?:[\w.-]+:)?)Signature(?=[\s>])([^>]*)>[\s\S]*?<\/\1Signature>[ \t]*\r?\n?/g, (all, prefix, attrs) =>
		declares(attrs, prefix) || (prefix && declares(xml, prefix)) ? '' : all);
	const d = new DOMParser().parseFromString(out, 'application/xml');
	if (d.getElementsByTagName('parsererror').length || d.getElementsByTagNameNS(DSIG, 'Signature').length) fail('sign_xml');
	return out;
}


const bytes = (s) => new TextEncoder().encode(s);
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/**
* Signs XML text with an enveloped XMLDSig signature (exclusive C14N, RSA or ECDSA, hash by the key: see hashOf) appended as the last
* child of the root element (spliced into the original text), with the certificate (and its chain). The signed
* properties follow XAdES-BES (baseline B-B, ETSI EN 319 132-1): SigningTime, SigningCertificateV2 (the digest of the
* signer's certificate, so it cannot be swapped for another one with the same key) and DataObjectFormat of the
* document. The result is verified with the same code the ISDOC viewer uses before it is returned.
*/
export async function signXml(xml, rec) {
	const m = /<\/[^<>\s]+\s*>\s*$/.exec(xml);
	if (!m || /^\s*<\?xml[^>]*\?>\s*<[^>]*\/>\s*$/.test(xml)) fail('sign_xml');
	const time = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
	const x509 = rec.certs.map((c) => `<X509Certificate>${c}</X509Certificate>`).join('');
	const hash = hashOf(rec);
	const sigMethod = SIG_URI[rec.keyType]?.[hash];
	if (!sigMethod) fail('sign_mismatch');
	const certDigest = bytesToB64(new Uint8Array(await crypto.subtle.digest(hash, Uint8Array.from(atob(rec.certs[0]), (c) => c.charCodeAt(0)))));
	const ref = (attrs, transforms) => `<Reference ${attrs}><Transforms>${transforms}</Transforms><DigestMethod Algorithm="${DIGEST_URI[hash]}"/><DigestValue></DigestValue></Reference>`;
	const template = `<Signature xmlns="${DSIG}" Id="uol-sig"><SignedInfo><CanonicalizationMethod Algorithm="${EXC_C14N}"/>`
		+ `<SignatureMethod Algorithm="${sigMethod}"/>`
		+ ref('Id="uol-ref" URI=""', `<Transform Algorithm="${ENVELOPED}"/><Transform Algorithm="${EXC_C14N}"/>`)
		+ ref(`Type="${XADES_PROPS_TYPE}" URI="#uol-props"`, `<Transform Algorithm="${EXC_C14N}"/>`)
		+ `</SignedInfo><SignatureValue></SignatureValue><KeyInfo><X509Data>${x509}</X509Data></KeyInfo>`
		+ `<Object><xades:QualifyingProperties xmlns:xades="${XADES}" Target="#uol-sig"><xades:SignedProperties Id="uol-props">`
		+ `<xades:SignedSignatureProperties><xades:SigningTime>${esc(time)}</xades:SigningTime>`
		+ `<xades:SigningCertificateV2><xades:Cert><xades:CertDigest><DigestMethod Algorithm="${DIGEST_URI[hash]}"/><DigestValue>${certDigest}</DigestValue></xades:CertDigest></xades:Cert></xades:SigningCertificateV2>`
		+ `</xades:SignedSignatureProperties><xades:SignedDataObjectProperties><xades:DataObjectFormat ObjectReference="#uol-ref">`
		+ `<xades:MimeType>application/xml</xades:MimeType></xades:DataObjectFormat></xades:SignedDataObjectProperties>`
		+ `</xades:SignedProperties></xades:QualifyingProperties></Object></Signature>`;

	const parse = (text) => {
		const d = new DOMParser().parseFromString(text, 'application/xml');
		if (d.getElementsByTagName('parsererror').length) fail('sign_xml');
		return d;
	};
	const doc = parse(xml.slice(0, m.index) + template + xml.slice(m.index));
	const sig = [...doc.documentElement.children].find((c) => c.localName === 'Signature' && c.namespaceURI === DSIG);
	const el = (name, root = sig) => root.getElementsByTagNameNS(DSIG, name);
	const digest = async (canon) => bytesToB64(new Uint8Array(await crypto.subtle.digest(hash, bytes(canon))));

	// C14N only serves to compute the digests; the delivered file is the original text with the signature spliced in,
	// so the content, its order and its notation stay exactly as the database produced them
	const [refDoc, refProps] = el('DigestValue');
	refDoc.textContent = await digest(canonicalize(doc, { exclusive: true, skip: sig }));
	refProps.textContent = await digest(canonicalize(sig.getElementsByTagNameNS(XADES, 'SignedProperties')[0], { exclusive: true }));
	const signed = bytes(canonicalize(el('SignedInfo')[0], { exclusive: true }));
	const value = bytesToB64(new Uint8Array(await crypto.subtle.sign(signAlgo(rec, hash), rec.key, signed)));
	const parts = [refDoc.textContent, refProps.textContent, value];
	const filled = template.replace(/<(DigestValue|SignatureValue)><\/\1>/g, (_, tag) => `<${tag}>${parts.shift()}</${tag}>`);
	const out = xml.slice(0, m.index) + filled + xml.slice(m.index);
	const check = await verifySignatures(parse(out));
	if (check.status !== 'valid') fail('sign_verify');
	return out;
}
