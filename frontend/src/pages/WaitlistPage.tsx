  import { useState, useEffect, type FormEvent } from 'react'
  import api from '@/lib/api'

  const LOGO_URL = 'https://res.cloudinary.com/dmjakrnby/image/upload/v1793388022/Tareva_Green_Ribbon_Logo%E6%9C%9F%E7%89%B9%E7%A0%81_bwxdjs.png'

  const CSS = `
  @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap');
  .wl{min-height:100vh}
  .wl{--dg:#1B5C3D;--nb:#0B1F18;--em:#092E20;--li:#A6E03A;--cr:#F7F5F0;--gr:#6d7a73;--line:#e3e5de}
  .wl, .wl *{box-sizing:border-box;margin:0}
  .wl{font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--cr);color:var(--nb);-webkit-font-smoothing:antialiased;line-height:1.5}
  .wl .wrap{width:min(1120px,100% - 40px);margin-inline:auto}
  .wl .hero{background:var(--em);color:var(--cr);padding:28px 0 72px;position:relative;overflow:hidden}
  .wl .hero:before{content:"";position:absolute;width:900px;height:900px;border-radius:50%;background:var(--dg);right:-420px;top:-300px;opacity:.55}
  .wl .nav{display:flex;align-items:center;justify-content:space-between;position:relative}
  .wl .nav img{height:84px;width:auto}
  .wl .nav a.cta-s{color:var(--nb);background:var(--li);font-weight:700;font-size:14px;padding:11px 20px;border-radius:99px;text-decoration:none}
  .wl .grid{display:grid;grid-template-columns:1.15fr .85fr;gap:56px;align-items:center;position:relative;margin-top:36px}
  .wl .chip{display:inline-flex;align-items:center;gap:10px;border:1.5px solid rgba(247,245,240,.35);border-radius:99px;padding:8px 16px;font-size:13px;font-weight:600;letter-spacing:.14em;text-transform:uppercase}
  .wl .chip i{width:9px;height:9px;border-radius:50%;background:var(--li);display:block}
  .wl h1{font-size:clamp(46px,8.2vw,104px);line-height:.95;letter-spacing:-.035em;font-weight:800;margin:26px 0 22px;text-transform:uppercase}
  .wl h1 span{color:var(--li);display:block}
  .wl .lead{font-size:clamp(17px,2.2vw,21px);max-width:560px;color:#cfd8d2}
  .wl .lead b{color:var(--cr)}
  .wl .card{background:var(--cr);color:var(--nb);border-radius:28px;padding:30px;box-shadow:0 30px 80px rgba(0,0,0,.35)}
  .wl .card h2{font-size:26px;letter-spacing:-.02em;line-height:1.1}
  .wl .card p.sub{color:var(--gr);font-size:14.5px;margin:8px 0 20px}
  .wl label.f{display:block;font-size:12px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--gr);margin:14px 0 6px}
  .wl input[type=text], .wl input[type=email], .wl input[type=tel], .wl select{width:100%;font:inherit;font-size:16px;padding:14px 16px;border-radius:14px;border:1.5px solid var(--line);background:#fff;color:var(--nb)}
  .wl input:focus, .wl select:focus{outline:3px solid rgba(166,224,58,.6);border-color:var(--dg)}
  .wl .opts{display:flex;flex-wrap:wrap;gap:8px;margin-top:2px}
  .wl .opts label{cursor:pointer}
  .wl .opts input{position:absolute;opacity:0;pointer-events:none}
  .wl .opts span{display:inline-block;padding:10px 14px;border-radius:99px;border:1.5px solid var(--line);background:#fff;font-size:14px;font-weight:600}
  .wl .opts input:checked+span{background:var(--dg);color:var(--cr);border-color:var(--dg)}
  .wl .opts input:focus-visible+span{outline:3px solid rgba(166,224,58,.7)}
  .wl .consent{display:flex;gap:10px;align-items:flex-start;font-size:13px;color:var(--gr);margin-top:16px}
  .wl .consent input{margin-top:3px;accent-color:var(--dg);width:18px;height:18px;flex:none}
  .wl button.main{width:100%;margin-top:18px;border:0;border-radius:99px;background:var(--li);color:var(--nb);font:800 17px Inter,sans-serif;letter-spacing:.02em;padding:18px 24px;cursor:pointer;text-transform:uppercase;transition:transform .15s,box-shadow .15s}
  .wl button.main:hover{transform:translateY(-2px);box-shadow:0 10px 24px rgba(166,224,58,.45)}
  .wl button.main:disabled{opacity:.6;cursor:wait;transform:none;box-shadow:none}
  .wl .err{color:#b3261e;font-size:14px;margin-top:12px;min-height:20px;font-weight:600}
  .wl .note{font-size:12.5px;color:var(--gr);margin-top:14px;text-align:center}
  .wl .hp{position:absolute;left:-9999px;opacity:0}
  .wl .done{text-align:center;padding:18px 4px}
  .wl .done .tick{width:68px;height:68px;border-radius:50%;background:var(--li);display:grid;place-items:center;margin:0 auto 18px}
  .wl .done h2{font-size:28px}
  .wl .done p{color:var(--gr);margin-top:10px}
  .wl section{padding:84px 0}
  .wl .eyebrow{font-size:13px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:var(--dg)}
  .wl h3.big{font-size:clamp(34px,5.4vw,64px);letter-spacing:-.03em;line-height:1;font-weight:800;margin:14px 0 40px;text-transform:uppercase;max-width:820px}
  .wl .steps{display:grid;grid-template-columns:repeat(3,1fr);gap:18px}
  .wl .step{background:#fff;border:1.5px solid var(--line);border-radius:26px;padding:28px}
  .wl .step b{display:grid;place-items:center;width:44px;height:44px;border-radius:50%;background:var(--dg);color:var(--li);font-size:18px;margin-bottom:18px}
  .wl .step h4{font-size:22px;letter-spacing:-.02em;margin-bottom:6px}
  .wl .step p{color:var(--gr);font-size:15.5px}
  .wl .feats{background:var(--dg);color:var(--cr)}
  .wl .feats .eyebrow{color:var(--li)}
  .wl .fg{display:grid;grid-template-columns:repeat(4,1fr);gap:14px}
  .wl .ft{border:1.5px solid rgba(247,245,240,.22);border-radius:22px;padding:24px}
  .wl .ft h4{font-size:19px;letter-spacing:-.01em;margin-bottom:6px}
  .wl .ft p{font-size:14.5px;color:#c9d6ce}
  .wl .ft.hl{background:var(--li);color:var(--nb);border-color:var(--li)}
  .wl .ft.hl p{color:#274016}
  .wl .vend{display:grid;grid-template-columns:1fr 1fr;gap:18px}
  .wl .vc{border-radius:30px;padding:36px;min-height:240px}
  .wl .vc.a{background:var(--em);color:var(--cr)}
  .wl .vc.b{background:var(--li)}
  .wl .vc h4{font-size:30px;letter-spacing:-.025em;line-height:1.05;margin-bottom:10px;text-transform:uppercase}
  .wl .vc p{max-width:420px;opacity:.92}
  .wl .final{background:var(--em);color:var(--cr);text-align:center}
  .wl .final h3{margin-inline:auto}
  .wl .final a{display:inline-block;background:var(--li);color:var(--nb);padding:18px 34px;border-radius:99px;font-weight:800;text-decoration:none;text-transform:uppercase}
  .wl footer{background:var(--nb);color:#9fb0a7;font-size:13.5px;padding:30px 0}
  .wl footer .wrap{display:flex;gap:12px 28px;justify-content:space-between;flex-wrap:wrap}
  @media(max-width:900px){.wl .grid{grid-template-columns:1fr;gap:36px}
  .wl .steps, .wl .vend{grid-template-columns:1fr}
  .wl .fg{grid-template-columns:1fr 1fr}
  .wl .nav img{height:68px}
  .wl section{padding:60px 0}}
  @media(max-width:520px){.wl .fg{grid-template-columns:1fr}
  .wl .card{padding:24px}}
  @media(prefers-reduced-motion:reduce){.wl, .wl *{transition:none!important;scroll-behavior:auto!important}}
  `

  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
  function cleanPhone(p: string) {
    p = p.replace(/[\s\-()]/g, '')
    if (/^0\d{10}$/.test(p)) return '+234' + p.slice(1)
    if (/^234\d{10}$/.test(p)) return '+' + p
    if (/^\+\d{8,15}$/.test(p)) return p
    return ''
  }

  const INTERESTS = [
    { value: 'group-savings', label: 'Group savings (Ajo)' },
    { value: 'pay-small-small', label: 'Pay Small Small' },
    { value: 'selling', label: 'Selling as a vendor' },
  ]

  export default function WaitlistPage() {
    const [name, setName] = useState('')
    const [email, setEmail] = useState('')
    const [phone, setPhone] = useState('')
    const [interests, setInterests] = useState<string[]>(['group-savings'])
    const [company, setCompany] = useState('') // honeypot: real people never fill this
    const [consent, setConsent] = useState(false)
    const [err, setErr] = useState('')
    const [busy, setBusy] = useState(false)
    const [done, setDone] = useState(false)
    const [duplicate, setDuplicate] = useState(false)

    useEffect(() => {
      const prev = document.title
      document.title = 'TAREVA | Save Together. Grow Together. Join the waitlist'
      return () => { document.title = prev }
    }, [])

    const goJoin = (e: React.MouseEvent) => {
      e.preventDefault()
      document.getElementById('join')?.scrollIntoView({ behavior: 'smooth' })
    }

    async function submit(e: FormEvent) {
      e.preventDefault()
      setErr('')
      const n = name.trim()
      const em = email.trim().toLowerCase()
      const raw = phone.trim()
      const ph = raw ? cleanPhone(raw) : ''
      if (n.length < 2) return setErr('Please enter your name.')
      if (!em && !raw) return setErr('Add an email or a phone number so we can reach you.')
      if (em && !emailRe.test(em)) return setErr("That email doesn't look right.")
      if (raw && !ph) return setErr('Enter a valid phone number, e.g. 0803 000 0000.')
      if (!consent) return setErr('Please tick the box so we can contact you about the launch.')
      setBusy(true)
      try {
        const r = await api.post('/waitlist', {
          name: n,
          email: em || undefined,
          phone: ph || undefined,
          interests,
          company,
          source: window.location.search.slice(0, 120) || undefined,
        })
        const data = (r as any)?.data?.data ?? (r as any)?.data
        setDuplicate(!!data?.duplicate)
        setDone(true)
        setTimeout(() => document.getElementById('join')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50)
      } catch (x: any) {
        const m = x?.response?.data?.message
        setErr(Array.isArray(m) ? m[0] : m || 'Something went wrong. Please try again.')
      } finally {
        setBusy(false)
      }
    }

    const toggle = (v: string, on: boolean) =>
      setInterests(list => (on ? [...list, v] : list.filter(x => x !== v)))

    return (
      <div className="wl">
        <style>{CSS}</style>

        <header className="hero">
          <div className="wrap">
            <nav className="nav">
              <img src={LOGO_URL} alt="TAREVA. Save Together. Grow Together." />
              <a className="cta-s" href="#join" onClick={goJoin}>Join the waitlist</a>
            </nav>
            <div className="grid">
              <div>
                <span className="chip"><i></i>Launching soon</span>
                <h1>Save together.<span>Grow together.</span></h1>
                <p className="lead">The digital <b>Ajo &amp; Esusu</b> platform for Nigeria. Save with your people, keep a wallet, shop with <b>Pay Small Small</b>, and buy from verified vendors. Be first in line when we launch.</p>
              </div>
              <div className="card" id="join">
                {!done ? (
                  <div>
                    <h2>Join the waitlist</h2>
                    <p className="sub">TAREVA has not launched yet. Joining the waitlist doesn't create an account. We'll tell you the moment we open.</p>
                    <form onSubmit={submit} noValidate>
                      <label className="f" htmlFor="name">Full name</label>
                      <input id="name" type="text" autoComplete="name" placeholder="e.g. Chioma Adeyemi" required value={name} onChange={e => setName(e.target.value)} />
                      <label className="f" htmlFor="email">Email</label>
                      <input id="email" type="email" autoComplete="email" placeholder="you@example.com" inputMode="email" value={email} onChange={e => setEmail(e.target.value)} />
                      <label className="f" htmlFor="phone">Phone / WhatsApp <span style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500 }}>(optional if you add email)</span></label>
                      <input id="phone" type="tel" autoComplete="tel" placeholder="0803 000 0000" inputMode="tel" value={phone} onChange={e => setPhone(e.target.value)} />
                      <label className="f">I'm interested in</label>
                      <div className="opts" role="group" aria-label="Interests">
                        {INTERESTS.map(o => (
                          <label key={o.value}>
                            <input type="checkbox" checked={interests.includes(o.value)} onChange={e => toggle(o.value, e.target.checked)} />
                            <span>{o.label}</span>
                          </label>
                        ))}
                      </div>
                      <input className="hp" type="text" name="website_url" tabIndex={-1} autoComplete="off" aria-hidden="true" value={company} onChange={e => setCompany(e.target.value)} />
                      <label className="consent">
                        <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />
                        <span>I agree that TAREVA may contact me about its launch. I can opt out at any time.</span>
                      </label>
                      <div className="err" role="alert" aria-live="polite">{err}</div>
                      <button className="main" type="submit" disabled={busy}>{busy ? 'Joining…' : 'Join the waitlist'}</button>
                      <p className="note">No payment. No spam. Just launch news.</p>
                    </form>
                  </div>
                ) : (
                  <div className="done">
                    <div className="tick"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#0B1F18" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg></div>
                    <h2>{duplicate ? "You're already on the list." : "You're on the list."}</h2>
                    <p>{duplicate ? "Good news: we have your details. We'll be in touch at launch." : "We'll contact you when TAREVA launches. Tell someone you'd save with."}</p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </header>

        <section>
          <div className="wrap">
            <div className="eyebrow">How Ajo works on TAREVA</div>
            <h3 className="big">Everyone contributes. Each gets a turn.</h3>
            <div className="steps">
              <div className="step"><b>1</b><h4>Create or join a group</h4><p>Start a savings circle with your people, or join one you're invited to.</p></div>
              <div className="step"><b>2</b><h4>Contribute regularly</h4><p>Everyone pays in on schedule, with payment reminders and a receipt for every payment.</p></div>
              <div className="step"><b>3</b><h4>Take your turn</h4><p>Members receive the payout in turns, following a clear payout schedule.</p></div>
            </div>
          </div>
        </section>

        <section className="feats">
          <div className="wrap">
            <div className="eyebrow">Built for how Nigerians save and shop</div>
            <h3 className="big">One app. Your people. Your money.</h3>
            <div className="fg">
              <div className="ft"><h4>Payment reminders</h4><p>Never miss a contribution date.</p></div>
              <div className="ft"><h4>Receipts for every payment</h4><p>A record of each contribution you make.</p></div>
              <div className="ft"><h4>Clear payout schedule</h4><p>See whose turn it is and when.</p></div>
              <div className="ft"><h4>Your TAREVA wallet</h4><p>Keep your funds in one place.</p></div>
              <div className="ft hl"><h4>Pay Small Small</h4><p>Need something? Pay for it in parts.</p></div>
              <div className="ft"><h4>Free to list</h4><p>Anyone can come and sell.</p></div>
              <div className="ft"><h4>Verified vendors</h4><p>Shop from vendors with a verified badge.</p></div>
              <div className="ft"><h4>Delivery or pickup</h4><p>You choose how you get your product.</p></div>
            </div>
          </div>
        </section>

        <section>
          <div className="wrap">
            <div className="eyebrow">Marketplace</div>
            <h3 className="big">Sell your products. Shop with confidence.</h3>
            <div className="vend">
              <div className="vc a"><h4>Anyone can sell. Free to list.</h4><p>Bring your products to TAREVA's marketplace and list them at no cost.</p></div>
              <div className="vc b"><h4>Shop from verified vendors.</h4><p>Customers see which vendors are verified, then choose delivery or pickup.</p></div>
            </div>
          </div>
        </section>

        <section className="final">
          <div className="wrap">
            <div className="eyebrow" style={{ color: 'var(--li)' }}>Launching soon</div>
            <h3 className="big">Be first in line.</h3>
            <a href="#join" onClick={goJoin}>Join the waitlist</a>
          </div>
        </section>

        <footer>
          <div className="wrap">
            <span>&copy; {new Date().getFullYear()} TAREVA. All rights reserved.</span>
            <span>TAREVA has not launched yet. Features shown are planned and may change.</span>
          </div>
        </footer>
      </div>
    )
  }