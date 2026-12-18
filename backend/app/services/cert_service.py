"""X.509 SSL certificate inspection, one-click / self-signed generation (DNS + IP SAN), and cross-engine PEM packaging."""

from datetime import datetime, timedelta, timezone
import ipaddress
import re
from typing import Dict, List, Tuple

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, ExtensionOID, NameOID


def parse_certificate_pem(cert_pem: str) -> Dict:
    """Parse X.509 metadata (CN, DNS + IP SANs, issuer, validity timestamps) from a PEM string."""
    raw = cert_pem.strip().encode("utf-8")
    cert = x509.load_pem_x509_certificate(raw)
    domains: List[str] = []
    try:
        san = cert.extensions.get_extension_for_oid(ExtensionOID.SUBJECT_ALTERNATIVE_NAME)
        for dns in san.value.get_values_for_type(x509.DNSName):
            if dns not in domains:
                domains.append(dns)
        for ip_val in san.value.get_values_for_type(x509.IPAddress):
            ip_s = str(ip_val)
            if ip_s not in domains:
                domains.append(ip_s)
    except x509.ExtensionNotFound:
        pass

    cn_attrs = cert.subject.get_attributes_for_oid(NameOID.COMMON_NAME)
    if cn_attrs:
        cn_val = str(cn_attrs[0].value)
        if cn_val not in domains:
            domains.insert(0, cn_val)

    issuer_attrs = cert.issuer.get_attributes_for_oid(NameOID.COMMON_NAME)
    issuer = str(issuer_attrs[0].value) if issuer_attrs else cert.issuer.rfc4514_string()

    return {
        "domains": ", ".join(domains),
        "primary_domain": domains[0] if domains else "openlb.local",
        "issuer": issuer,
        "not_before": cert.not_valid_before_utc,
        "not_after": cert.not_valid_after_utc,
    }


def _to_san_entry(token: str) -> x509.GeneralName:
    """Convert a domain string or IPv4/IPv6 string into the proper X.509 GeneralName."""
    try:
        ip_obj = ipaddress.ip_address(token)
        return x509.IPAddress(ip_obj)
    except ValueError:
        return x509.DNSName(token)


def generate_self_signed_cert(
    common_name: str,
    san_domains: str = "",
    valid_days: int = 3650,
    include_wildcard: bool = True,
) -> Tuple[str, str, Dict]:
    """Generate a browser-compatible RSA-2048 X.509 certificate supporting both DNS names and IP SANs."""
    cn = (common_name or "").strip() or "openlb.internal"
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    subject = issuer = x509.Name(
        [
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "OpenLB Certificate Authority"),
            x509.NameAttribute(NameOID.COMMON_NAME, cn[:64]),
        ]
    )

    tokens: List[str] = [cn]
    # Auto-add wildcard *.domain if cn is a normal multi-label domain (not an IP and not already wildcard)
    is_ip = False
    try:
        ipaddress.ip_address(cn)
        is_ip = True
    except ValueError:
        is_ip = False

    if include_wildcard and not is_ip and not cn.startswith("*.") and "." in cn:
        tokens.append(f"*.{cn}")

    for item in re.split(r"[,;\s]+", san_domains or ""):
        val = item.strip()
        if val and val not in tokens:
            tokens.append(val)

    san_entries = [_to_san_entry(t) for t in tokens]
    now = datetime.now(timezone.utc)

    builder = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=max(1, valid_days)))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=True,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH, ExtendedKeyUsageOID.CLIENT_AUTH]),
            critical=False,
        )
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
    )
    cert = builder.sign(key, hashes.SHA256())

    cert_pem = cert.public_bytes(serialization.Encoding.PEM).decode("utf-8")
    key_pem = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.TraditionalOpenSSL,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")

    meta = parse_certificate_pem(cert_pem)
    return cert_pem, key_pem, meta


def split_combined_pem(raw_text: str) -> Tuple[str, str, str]:
    """Extract certificate PEM, optional intermediate chain PEM, and private key PEM if uploaded in a single file."""
    certs = re.findall(
        r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
        raw_text,
        re.DOTALL,
    )
    keys = re.findall(
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
        raw_text,
        re.DOTALL,
    )
    leaf = certs[0].strip() if certs else ""
    chain = "\n".join(c.strip() for c in certs[1:]) if len(certs) > 1 else ""
    priv = keys[0].strip() if keys else ""
    return leaf, chain, priv


def build_engine_cert_files(cert_pem: str, key_pem: str, chain_pem: str = "") -> Dict[str, str]:
    """Build cross-engine certificate artifacts: Nginx split PEMs and HAProxy combined PEM."""
    fullchain = cert_pem.strip() + ("\n" + chain_pem.strip() if chain_pem.strip() else "") + "\n"
    privkey = key_pem.strip() + "\n"
    haproxy_combined = fullchain + privkey
    return {
        "nginx_fullchain": fullchain,
        "nginx_privkey": privkey,
        "haproxy_combined": haproxy_combined,
    }
