"""X.509 SSL certificate inspection, self-signed generation, and cross-engine PEM packaging."""

from datetime import datetime, timedelta, timezone
from typing import Dict, Tuple

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtensionOID, NameOID


def parse_certificate_pem(cert_pem: str) -> Dict:
    """Parse X.509 metadata (CN, SANs, issuer, validity timestamps) from a PEM string."""
    cert = x509.load_pem_x509_certificate(cert_pem.encode("utf-8"))
    domains = []
    try:
        san = cert.extensions.get_extension_for_oid(ExtensionOID.SUBJECT_ALTERNATIVE_NAME)
        domains = list(san.value.get_values_for_type(x509.DNSName))
    except x509.ExtensionNotFound:
        pass

    cn_attrs = cert.subject.get_attributes_for_oid(NameOID.COMMON_NAME)
    if cn_attrs:
        cn_val = str(cn_attrs[0].value)
        if cn_val not in domains:
            domains.insert(0, cn_val)

    issuer_attrs = cert.issuer.get_attributes_for_oid(NameOID.COMMON_NAME)
    issuer = str(issuer_attrs[0].value) if issuer_attrs else cert.issuer.rfc4514_string()

    not_before = cert.not_valid_before_utc
    not_after = cert.not_valid_after_utc

    return {
        "domains": ", ".join(domains),
        "issuer": issuer,
        "not_before": not_before,
        "not_after": not_after,
    }


def generate_self_signed_cert(
    common_name: str, san_domains: str = "", valid_days: int = 365
) -> Tuple[str, str, Dict]:
    """Generate an RSA 2048 self-signed certificate and private key in PEM format."""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name(
        [
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "OpenLB Self-Signed"),
            x509.NameAttribute(NameOID.COMMON_NAME, common_name.strip()),
        ]
    )

    now = datetime.now(timezone.utc)
    dns_list = [common_name.strip()]
    for item in san_domains.replace(",", " ").split():
        val = item.strip()
        if val and val not in dns_list:
            dns_list.append(val)

    builder = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=valid_days))
        .add_extension(
            x509.SubjectAlternativeName([x509.DNSName(d) for d in dns_list]),
            critical=False,
        )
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
