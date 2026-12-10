Public Russian Trusted Root CA certificate for the T-Bank API TLS chain.

Source (downloaded over verified HTTPS on 2026-12-10):
https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt

Certificate SHA-256 fingerprint:
`D26D2D0231B7C39F92CC738512BA54103519E4405D68B5BD703E9788CA8ECF31`

T-Bank documentation:
https://developer.tbank.ru/docs/tls-settings

The certificate is public, not a private key. TBANK_CA_FILE adds it only to the
T-Bank HTTPS agent together with the existing Node roots. Certificate verification
stays enabled; the OS trust store and other providers are unchanged.
