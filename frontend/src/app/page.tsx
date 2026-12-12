'use client';

import { useState } from 'react';
import SwapWidget from '@/components/SwapWidget';
import RoutePreview from '@/components/RoutePreview';

export default function Home() {
  const [route, setRoute] = useState<any>(null);

  return (
    <div
      style={{
        maxWidth: '480px',
        margin: '0 auto',
        padding: '40px 16px 80px',
      }}
    >
      {/* Hero */}
      <div style={{ marginBottom: '24px' }}>
        <div
          style={{
            fontSize: '11px',
            fontWeight: 600,
            color: '#8a8f9c',
            letterSpacing: '1.2px',
            textTransform: 'uppercase',
            marginBottom: '10px',
          }}
        >
          Non-custodial execution on Stellar
        </div>
        <h1
          style={{
            fontSize: '24px',
            fontWeight: 600,
            color: '#e1e4ea',
            letterSpacing: '-0.4px',
            lineHeight: 1.25,
            marginBottom: '10px',
          }}
        >
          Execution and settlement for Stellar assets
        </h1>
        <p style={{ fontSize: '14px', color: '#8a8f9c', lineHeight: '1.6' }}>
          Smart order routing across on-chain venues, and RFQ with firm quotes at NAV
          for tokenized assets. Every trade settles atomically in a single transaction.
        </p>
      </div>

      {/* Swap Widget */}
      <SwapWidget onRouteComputed={setRoute} />

      {/* Route Preview */}
      {route && route.segments && route.segments.length > 0 && (
        <div style={{ marginTop: '12px' }}>
          <RoutePreview route={route} />
        </div>
      )}

      {/* How it works */}
      <div
        style={{
          marginTop: '40px',
          background: '#12151b',
          border: '1px solid #181c24',
          borderRadius: '8px',
          padding: '20px',
        }}
      >
        <div
          style={{
            fontSize: '11px',
            fontWeight: 600,
            color: '#8a8f9c',
            letterSpacing: '1.2px',
            textTransform: 'uppercase',
            marginBottom: '16px',
          }}
        >
          Execution methods
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {[
            {
              num: '1',
              title: 'Instant Swap',
              desc: 'Immediate execution. Orders are routed and split across SwapBook, Stellar DEX, Aqua, SushiSwap, Curve and AXIS for the best net price.',
              fee: 'Venue fees only, no markup',
              feeColor: '#8a8f9c',
            },
            {
              num: '2',
              title: 'RFQ',
              desc: 'Request firm quotes from makers, priced at net asset value for tokenized assets. Accepting a quote settles both legs in one transaction, with no escrow. If no maker responds, a standing order can be posted at NAV.',
              fee: '0.5 bps protocol fee',
              feeColor: '#8a8f9c',
            },
          ].map((step) => (
            <div key={step.num} style={{ display: 'flex', gap: '14px' }}>
              <div
                style={{
                  width: '28px',
                  height: '28px',
                  borderRadius: '6px',
                  background: 'rgba(63, 131, 217, 0.1)',
                  color: '#3f83d9',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '13px',
                  fontWeight: 700,
                  flexShrink: 0,
                }}
              >
                {step.num}
              </div>
              <div>
                <div
                  style={{
                    fontSize: '14px',
                    fontWeight: 600,
                    color: '#e1e4ea',
                    marginBottom: '4px',
                  }}
                >
                  {step.title}
                </div>
                <div style={{ fontSize: '13px', color: '#8a8f9c', lineHeight: '1.5' }}>
                  {step.desc}
                </div>
                <div
                  style={{
                    fontSize: '12px',
                    fontWeight: 600,
                    color: step.feeColor,
                    marginTop: '4px',
                  }}
                >
                  {step.fee}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
