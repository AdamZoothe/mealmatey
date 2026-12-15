"""Build the standalone Meal Matey site from the app page.

Takes the same index.html the Claude version runs, then adds the standalone
layer: Supabase storage, sign-in, the Claude proxy, and PWA wiring.
Usage: python3 build.py <app index.html> <supabase url> <supabase anon key>
"""
import json, pathlib, shutil, sys

src, url, key = sys.argv[1], sys.argv[2], sys.argv[3]
root = pathlib.Path(__file__).parent
s = pathlib.Path(src).read_text()
platform = (root / 'src/platform.html').read_text().replace('__SUPABASE_URL__', url).replace('__SUPABASE_ANON_KEY__', key)
css = (root / 'src/platform.css').read_text()


def rep(a, b, n=1):
    global s
    assert s.count(a) == n, (s.count(a), a[:80])
    s = s.replace(a, b)


# head: install metadata
rep('<title>Meal Matey</title>', '<title>Meal Matey</title>\n'
    '<link rel="manifest" href="/manifest.webmanifest">\n'
    '<meta name="theme-color" content="#ffe7dc">\n'
    '<meta name="mobile-web-app-capable" content="yes">\n'
    '<meta name="apple-mobile-web-app-capable" content="yes">\n'
    '<meta name="apple-mobile-web-app-title" content="Meal Matey">\n'
    '<meta name="description" content="Your kitchen mate: plans the week around everyone you cook for.">\n'
    '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">\n'
    '<link rel="icon" type="image/png" sizes="32x32" href="/icons/favicon-32.png">')
# Cloudflare Web Analytics: cookieless, so no consent banner. Token lives in src/site.json (public, not a secret).
import json as _json, os as _os
_site = _json.load(open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), 'src', 'site.json')))
if _site.get('cf_beacon_token'):
    rep('</body>', '<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon=\'{"token":"' + _site['cf_beacon_token'] + '"}\'></script>\n</body>')
rep('</style></head>', css + '</style></head>')
# platform layer goes in before the app script so window.claude exists when the app boots
anchor = '<script>\n{\nconst $=s=>document.querySelector(s);'
rep(anchor, platform + anchor)
# kitchen panel (invite code, sign out) on the People tab
rep("'<div class=\"pmode\">",
    "(window.MM&&MM.household?'<div class=\"kit\"><div><b>'+esc(MM.household.name)+'</b><p class=\"note\">Share your kitchen and you’ll both see the same plan, shopping list and pantry. Send an invite link, or give them the code to type in.</p></div><button class=\"btn tom kinv\" data-act=\"invite\">Invite someone</button><span class=\"kcode\" title=\"Invite code\">'+esc(MM.household.invite_code)+'</span><button class=\"btn sm ghost\" data-a=\"tour\">How it works</button><button class=\"btn sm ghost\" data-act=\"signout\">Sign out</button><div id=\"mmai\"></div><details class=\"impold\"><summary>Moving from the old Meal Matey?</summary><p class=\"note\">In the old app, go to Pantry, tap Export all data, then Copy. Paste it here.</p><textarea id=\"impjson\" rows=\"4\" placeholder=\"Paste the export here\"></textarea><div class=\"sbar\"><button class=\"btn sm tom\" data-a=\"impold\">Bring it across</button><span id=\"impmsg\" class=\"note\"></span></div></details></div>':'')+'<div class=\"pmode\">")
rep("  case'tnew':", "  case'signout':if(window.MM)MM.signOut();return;\n  case'invite':if(window.MM)MM.invite().then(r=>{if(r==='copied')flash('Invite link copied. Paste it into a message.')});return;\n  case'tnew':")
# friendlier messages for the standalone limits
rep("if(c==='not_granted'){", "if(c==='payment_required'){flash(PR('Your free month’s up. Add your own AI key on People and I’m free for good.','Yer free month’s up, Cap’n. Add yer own AI key on People.'));return}if(c==='key_invalid'){flash('Your AI key isn’t working. Check it on People.');return}if(c==='unavailable'){flash((e&&e.message)||'The AI didn’t answer. Try again.');return}if(c==='not_granted'){")

out = root / 'public'
(out / 'index.html').write_text(s)
print('built', len(s), 'bytes')
