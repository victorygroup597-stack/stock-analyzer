# Render par website online karna (free)

## Step 1 — GitHub par code daalein (git install ki zaroorat nahi)
1. https://github.com par free account banayein (ya login karein).
2. Upar right me **+ → New repository** dabayein.
   - Name: `stock-analyzer`
   - **Public** chunein (Render free plan ke liye aasaan)
   - **Create repository** dabayein.
3. Agle page par **"uploading an existing file"** link par click karein.
4. Is folder se ye files aur folder **drag & drop** karein:
   - `server.mjs`
   - `package.json`
   - `render.yaml`
   - `README.md`
   - `public` folder (poora folder drag karein, andar `index.html` hai)
5. Neeche **Commit changes** dabayein.
6. Check karein: repo me `public/index.html` dikh raha ho.

## Step 2 — Render par deploy
1. https://render.com par jaayein → **Get Started** → **GitHub se sign up** karein.
2. Dashboard me **+ New → Web Service** dabayein.
3. Apna `stock-analyzer` repo chunein (pehli baar GitHub access "Allow" karna padega).
4. Settings:
   - **Language / Runtime:** Node
   - **Build Command:** `echo "no build needed"`
   - **Start Command:** `node server.mjs`
   - **Instance Type:** Free
5. **Deploy Web Service** dabayein. 1–3 minute me log me dikhega:
   `Stock Analyzer chal raha hai`
6. Upar aapka link milega, jaise: `https://stock-analyzer-xxxx.onrender.com`
   — yahi link logon ko bhejein.

## Dhyan dein
- Free plan me 15 minute koi na aaye to website so jaati hai; agla visitor aane par
  pehli baar khulne me ~50 second lagte hain. Uske baad tez chalti hai.
- Code badalne par GitHub me nayi file upload karein — Render apne aap dobara deploy karega.
- Agar dashboard par data na aaye (Yahoo kabhi-kabhi cloud servers ko rok deta hai),
  Render me **Logs** tab kholkar error copy karke batayein.
