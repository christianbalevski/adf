#!/bin/sh
# Runs in the supervisor's private network namespace before the VMM starts.
# Accept only replies, including QEMU control traffic initiated by the
# supervisor. An offline TAP has neither a forwarding rule nor an uplink.
set -eu
ip tuntap add dev adftap mode tap user 65532
ip address add 192.0.2.1/30 dev adftap
control=''
if [ "$2" = qemu ]; then
  control='iifname "adftap" ip saddr 192.0.2.2 ip daddr 192.0.2.1 tcp sport 5050 ct state established accept'
fi
nft -f - <<RULES
table inet adf {
  chain input {
    type filter hook input priority filter; policy drop;
    iifname lo accept
    $control
    iifname "eth0" ct state established,related accept
  }
  chain forward {
    type filter hook forward priority filter; policy drop;
  }
}
RULES
if [ -n "$1" ]; then
nft -f - <<RULES
table inet adf {
  chain forward {
    iifname "eth0" oifname "adftap" ip daddr 192.0.2.2 ct state established,related accept
    iifname "adftap" oifname "eth0" ip saddr 192.0.2.2 jump outbound
  }
  chain outbound {
    ip daddr $1 meta l4proto { tcp, udp } th dport 53 accept
    ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 168.63.129.16, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4 } counter drop
    meta l4proto { tcp, udp, icmp } accept
  }
  chain nat {
    type nat hook postrouting priority srcnat;
    oifname "eth0" ip saddr 192.0.2.2 masquerade
  }
}
RULES
fi
ip link set adftap up
