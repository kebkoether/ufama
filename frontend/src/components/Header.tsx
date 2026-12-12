'use client';

import { useEffect, useRef, useState } from 'react';
import { useWallet } from '@/context/WalletContext';
import Logo from '@/components/Logo';

const IS_MAINNET = (process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? '').startsWith('Public Global');

export default function Header() {
  const { connected, address, loading, connect, disconnect } = useWallet();
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const copyAddress = async () => {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {}
  };

  return (
    <header
      style={{
        position: 'relative',
        zIndex: 10,
        borderBottom: '1px solid #181c24',
        backdropFilter: 'blur(12px)',
        background: 'rgba(11, 14, 17, 0.8)',
      }}
    >
      <nav
        style={{
          maxWidth: '1200px',
          margin: '0 auto',
          padding: '0 24px',
          height: '64px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        {/* Logo */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <Logo size={36} />
          <span
            style={{
              fontSize: '18px',
              fontWeight: 700,
              color: '#e1e4ea',
              letterSpacing: '-0.3px',
            }}
          >
            Ufama
          </span>
          <span
            style={{
              fontSize: '11px',
              fontWeight: 500,
              color: IS_MAINNET ? '#22c55e' : '#f59e0b',
              background: IS_MAINNET ? 'rgba(34, 197, 94, 0.1)' : 'rgba(245, 158, 11, 0.12)',
              padding: '2px 8px',
              borderRadius: '4px',
              letterSpacing: '0.5px',
            }}
          >
            {IS_MAINNET ? 'MAINNET' : 'TESTNET'}
          </span>
        </div>

        {/* Nav Links */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '32px' }}>
          <a
            href="/"
            style={{ fontSize: '14px', fontWeight: 500, color: '#e1e4ea', textDecoration: 'none' }}
          >
            Swap
          </a>
          <a
            href="/orders"
            style={{ fontSize: '14px', fontWeight: 500, color: '#8a8f9c', textDecoration: 'none' }}
          >
            Orders
          </a>
          <a
            href="/docs"
            style={{ fontSize: '14px', fontWeight: 500, color: '#8a8f9c', textDecoration: 'none' }}
          >
            Docs
          </a>

          {connected && address ? (
            <div ref={menuRef} style={{ position: 'relative' }}>
              <button
                onClick={() => setMenuOpen((v) => !v)}
                style={{
                  background: '#181c24',
                  color: '#e1e4ea',
                  border: menuOpen ? '1px solid #3f83d9' : '1px solid #262b36',
                  borderRadius: '6px',
                  padding: '10px 16px',
                  fontSize: '14px',
                  fontWeight: 500,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#22c55e' }} />
                {address.slice(0, 4)}...{address.slice(-4)}
                <span style={{ fontSize: '10px', opacity: 0.6 }}>▾</span>
              </button>

              {menuOpen && (
                <div
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    right: 0,
                    background: '#12151b',
                    border: '1px solid #262b36',
                    borderRadius: '8px',
                    padding: '6px',
                    minWidth: '200px',
                    boxShadow: '0 16px 48px rgba(0,0,0,0.5)',
                  }}
                >
                  <div
                    style={{
                      padding: '8px 10px',
                      fontSize: '11px',
                      color: '#565b68',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                      wordBreak: 'break-all',
                    }}
                  >
                    {address.slice(0, 10)}…{address.slice(-8)}
                  </div>
                  <button onClick={copyAddress} style={menuItemStyle}>
                    {copied ? '✓ Copied' : 'Copy address'}
                  </button>
                  <button
                    onClick={() => {
                      setMenuOpen(false);
                      // Opens the Wallets Kit picker — choose any supported
                      // wallet (Freighter, xBull, LOBSTR, Albedo, Hana, …)
                      disconnect();
                      setTimeout(() => connect(), 100);
                    }}
                    style={menuItemStyle}
                  >
                    Switch wallet
                  </button>
                  <button
                    onClick={() => {
                      setMenuOpen(false);
                      disconnect();
                    }}
                    style={{ ...menuItemStyle, color: '#ef4444' }}
                  >
                    Disconnect
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button
              onClick={connect}
              disabled={loading}
              style={{
                background: '#3f83d9',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                padding: '10px 20px',
                fontSize: '14px',
                fontWeight: 600,
                cursor: loading ? 'wait' : 'pointer',
                letterSpacing: '-0.2px',
                opacity: loading ? 0.7 : 1,
              }}
            >
              {loading ? 'Connecting...' : 'Connect Wallet'}
            </button>
          )}
        </div>
      </nav>
    </header>
  );
}

const menuItemStyle: React.CSSProperties = {
  display: 'block',
  width: '100%',
  textAlign: 'left',
  padding: '9px 10px',
  background: 'transparent',
  border: 'none',
  borderRadius: '6px',
  color: '#e1e4ea',
  fontSize: '13px',
  cursor: 'pointer',
};
