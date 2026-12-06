# Stock Analyzer — NSE / BSE

## Kaise chalayein
1. Node.js install hona chahiye (v18+). Koi npm package nahi chahiye.
2. Is folder me terminal kholein aur chalayein:  `node server.mjs`
3. Browser me kholein: http://localhost:3000

## Kya milta hai
- **Dashboard**: NIFTY, SENSEX, Bank Nifty, sector indices, India VIX + Nifty 50 screener (filters: 200/50 DMA, P/E, P/B, dividend, volume shocker, 52W high).
- **Stock Analysis** (NSE ya BSE): 
  - Fundamentals: P/E vs sector peer P/E, PEG, P/B, ROCE, ROE, OPM, Sales/Profit CAGR, D/E, Interest coverage, FCF, OCF, Promoter, FII+DII, Dividend
  - Daily trend: VWAP, 9/15 EMA (15m), hourly RSI, volume, candle patterns
  - Weekly trend: 50 SMA, 20 EMA, MACD crossover, RSI, 20-day breakout
  - Monthly trend: 200 SMA, golden cross, weekly Bollinger squeeze, sector index trend, relative strength vs Nifty
  - Option buying setup: Beta, NR7, volume shocker, trending/sideways, liquidity, CE/PE bias
  - Support/Resistance (swing levels + pivot points), chart with RSI/MACD/Bollinger
  - Futuristic: Sales/Profit/CapEx history, R&D, qualitative checklist, Annual Report links

- **🔴 Live Panel**: apni watchlist (NSE, BSE, indices) jo har 1 second update hoti hai — price flash, day range, volume shocker. Symbols browser me save rehte hain. Stock Analysis page ka price bhi live update hota hai.
- **Data Sources panel**: har stock ke liye Yahoo Finance, NSE, NSE Option Chain, BSE, Screener.in, Google Finance ke direct links.

## Limitations
- Data Yahoo Finance se, ~15 min delayed.
- NSE ka option chain (OI, PCR, IV, Greeks), delivery %, pledged shares aur promoter holding change automated access ko block karta hai — inke liye NSE ke links diye gaye hain.
- "Promoter holding" Yahoo ke "insiders %" se liya gaya proxy hai.
- Educational tool hai, investment advice nahi.
