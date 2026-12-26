#!/usr/bin/env bash
# Makes this PC's own certificate authority and the site's certificate.
# Usage: make-cert.sh <folder> <name>
set -euo pipefail
dir=$1 name=$2
umask 077
mkdir -p "$dir"
cd "$dir"

if [[ ! -f ca.key || ! -f ca.crt ]]; then
  # The name limits mean that a device trusting this authority trusts it for
  # this site only, never for any other website.
  cat > ca.cnf <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = MyAI on $(hostname)
[ext]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;DNS:$name, permitted;DNS:localhost, permitted;IP:127.0.0.1/255.255.255.255
EOF
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -days 3650 -config ca.cnf -keyout ca.key -out ca.crt 2>/dev/null
  rm -f server.crt ca.cnf
fi

# Renew when under 90 days are left. Apple devices refuse more than 825 days.
if [[ ! -f server.crt ]] || ! openssl x509 -in server.crt -noout -checkend $((90 * 86400)) >/dev/null; then
  cat > server.ext <<EOF
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:$name, DNS:localhost, IP:127.0.0.1
EOF
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -subj "/CN=$name" -keyout server.key -out server.csr 2>/dev/null
  openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 800 -sha256 -extfile server.ext -out server.crt 2>/dev/null
  rm -f server.csr server.ext
  echo "New certificate made for $name."
fi
