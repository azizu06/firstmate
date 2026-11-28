#!/bin/sh
# Stand-in for the external quota-axi dependency: serves one synthetic snapshot.
echo "quota-axi $*" >> "$LAB_QUOTA_CALLS"
cat "$LAB_QUOTA_SNAPSHOT"
