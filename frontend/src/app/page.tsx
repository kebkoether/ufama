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
        padding: '56px 16px 80px',
      }}
    >
      {/* Hero */}
      <div style={{ textAlign: 'center', marginBottom: '32px' }}>
        <h1
          style={{
            fontSize: '40px',
            fontWeight: 700,
            color: '#f1f3f8',
            letterSpacing: '-1.6px',
            lineHeight: 1.08,
          }}
        >
          Smart execution
          <br />
          <span style={{ color: '#b9a5ff' }}>for Stellar assets</span>
        </h1>
        <div
          style={{
            width: '72px',
            height: '3px',
            borderRadius: '2px',
            background: 'linear-gradient(90deg, #6366f1, #8b5cf6)',
            margin: '16px auto 14px',
          }}
        />
        <p style={{ fontSize: '15px', color: '#9aa3b2', lineHeight: '1.6' }}>
          Instant routes, firm RFQ quotes and scheduled TWAP execution in one place.
          Review the route, costs and protections before you sign.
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
          background: '#131722',
          border: '1px solid #1a1f2e',
          borderRadius: '16px',
          padding: '20px',
        }}
      >
        <div
          style={{
            fontSize: '11px',
            fontWeight: 600,
            color: '#9aa3b2',
            letterSpacing: '1.2px',
            textTransform: 'uppercase',
            marginBottom: '16px',
          }}
        >
          How it works
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {[
            {
              num: '1',
              title: 'Smart Routing',
              desc: 'Immediate execution. Orders are routed and split across SwapBook, Stellar DEX, Aqua, SushiSwap, Curve and AXIS for the best net price.',
              fee: 'No flat protocol fee. If a swap executes better than quoted, the protocol keeps a share of the improvement, shown in the quote.',
              feeColor: '#9aa3b2',
            },
            {
              num: '2',
              title: 'Atomic RFQ',
              desc: 'Request firm quotes from makers. Each quote is priced relative to net asset value for tokenized assets and shows its distance from NAV. Accepting a quote settles both legs in one transaction, with no escrow. If no maker responds, a standing order can be posted at NAV.',
              fee: '0.5 bps protocol fee, on top of the maker\'s price',
              feeColor: '#9aa3b2',
            },
          ].map((step) => (
            <div key={step.num} style={{ display: 'flex', gap: '14px' }}>
              <div
                style={{
                  width: '28px',
                  height: '28px',
                  borderRadius: '6px',
                  background: 'rgba(99, 102, 241, 0.1)',
                  color: '#818cf8',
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
                <div style={{ fontSize: '13px', color: '#9aa3b2', lineHeight: '1.5' }}>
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
