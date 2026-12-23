//go:build windows

package tun

import (
	"net"
	"testing"
)

func TestIsPublicRoutableIP(t *testing.T) {
	cases := []struct {
		ip   string
		want bool
	}{
		{ip: "127.0.0.1", want: false},
		{ip: "::1", want: false},
		{ip: "10.8.0.19", want: false},
		{ip: "10.144.144.1", want: false},
		{ip: "172.16.0.1", want: false},
		{ip: "192.168.20.39", want: false},
		{ip: "100.64.0.1", want: false},
		{ip: "100.125.221.124", want: false},
		{ip: "198.18.0.78", want: false},
		{ip: "198.19.1.2", want: false},
		{ip: "169.254.1.1", want: false},
		{ip: "fc00::1", want: false},
		{ip: "fe80::1", want: false},
		{ip: "1.1.1.1", want: true},
		{ip: "223.5.5.5", want: true},
		{ip: "14.215.177.39", want: true},
		{ip: "2400:3200::1", want: true},
	}
	for _, tc := range cases {
		if got := isPublicRoutableIP(net.ParseIP(tc.ip)); got != tc.want {
			t.Errorf("isPublicRoutableIP(%s) = %v, want %v", tc.ip, got, tc.want)
		}
	}
}
