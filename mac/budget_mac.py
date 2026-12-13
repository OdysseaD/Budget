#!/usr/bin/env python3
"""Budget : le petit facteur du Mac (aucune IA, aucune donnée personnelle dans ce fichier).

Toutes les 10 minutes (LaunchAgent), sans rien faire si rien n'a changé :
  - dépose le fichier d'opérations bancaires s'il a changé (synchro Enable Banking du matin) ;
  - dépose le texte de ta note « liquide » si elle a changé (relue une fois par jour) ;
  - traite le bouton « Synchroniser maintenant » quand la fonction « bank » de Supabase n'est pas là
    (une synchro au plus par tranche de la journée : nuit, matin, après-midi, soir ; la banque limite à 4 par jour) ;
  - traite les demandes « Envoyer vers l'Excel » de l'appli : copie de sauvegarde du tracker,
    puis nouvel onglet du mois rempli (opérations en H3, budgets en colonne C).

Le Mac n'a qu'un code secret limité (créé dans l'appli : Réglages > Ton Mac). Avec lui, il peut
seulement déposer ces deux choses et lire les demandes d'Excel. Il ne lit jamais tes données.

Usage :
  python3 budget_mac.py relier --tracker "chemin/du/tracker.xlsx" --sauvegardes "dossier"
        (lit le code dans le presse-papiers du Mac, sans l'afficher)
  python3 budget_mac.py tout          ce que fait le LaunchAgent toutes les 10 minutes
  python3 budget_mac.py note          affiche ce que le script lit dans la note (pour vérifier)
  python3 budget_mac.py transferer-banques
        confie à la fonction « bank » de Supabase les accès SG et Revolut déjà validés sur ce Mac
        (sessions.json), pour que le bouton de l'appli interroge la banque sans le Mac
"""
import datetime as dt, hashlib, json, os, re, shutil, subprocess, sys, tempfile, urllib.request

DOSSIER = os.path.dirname(os.path.abspath(__file__))
CONFIG = os.path.join(DOSSIER, "mac_link.json")
ETAT = os.path.join(DOSSIER, "mac_state.json")
JOURNAL = os.path.join(DOSSIER, "journal.txt")
SUPABASE_URL = "https://gqoeiacahpcikjetlokr.supabase.co"
SUPABASE_KEY = "sb_publishable_wS7OukaEcNAtDHGBSeot6w_cf93vzBB"  # publique par nature


def log(msg):
    ligne = f"{dt.datetime.now():%Y-%m-%d %H:%M} [mac] {msg}"
    print(ligne)
    with open(JOURNAL, "a") as f:
        f.write(ligne + "\n")


def lire(chemin, defaut):
    try:
        with open(chemin) as f:
            return json.load(f)
    except (OSError, ValueError):
        return defaut


def ecrire(chemin, obj):
    with open(chemin, "w") as f:
        json.dump(obj, f, indent=1, ensure_ascii=False)
    os.chmod(chemin, 0o600)


def rpc(cfg, nom, args):
    req = urllib.request.Request(f"{SUPABASE_URL}/rest/v1/rpc/{nom}", data=json.dumps(args).encode(), method="POST",
                                 headers={"apikey": SUPABASE_KEY, "Authorization": "Bearer " + SUPABASE_KEY,
                                          "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            corps = r.read()
            return json.loads(corps) if corps else None
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{nom} : erreur {e.code} {e.read().decode()[:300]}")


def empreinte(texte):
    return hashlib.sha256(texte.encode()).hexdigest()


# ---------- liaison ----------
def cmd_relier(args):
    code = subprocess.run(["pbpaste"], capture_output=True, text=True).stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{48}", code):
        sys.exit("Le presse-papiers ne contient pas le code du Mac. Dans l'appli : Réglages > Ton Mac > Relier mon Mac, puis relance.")
    cfg = lire(CONFIG, {})
    cfg["token"] = code
    for i, a in enumerate(args):
        if a == "--tracker":
            cfg["tracker"] = os.path.expanduser(args[i + 1])
        if a == "--sauvegardes":
            cfg["sauvegardes"] = os.path.expanduser(args[i + 1])
        if a == "--note":
            cfg["note"] = args[i + 1]
    cfg.setdefault("note", "liquide")
    cfg.setdefault("operations", os.path.join(DOSSIER, "operations.csv"))
    ecrire(CONFIG, cfg)
    try:
        rpc(cfg, "budget_mac_requests", {"p_token": code})
        log("Mac relié à l'appli (code vérifié).")
    except RuntimeError as e:
        sys.exit(f"Code refusé par le coffre en ligne : {e}")


# ---------- dépôts ----------
def note_texte(nom):
    script = f'''tell application "Notes"
  set L to (every note whose name is "{nom}")
  if (count of L) = 0 then set L to (every note whose name contains "{nom}")
  if (count of L) = 0 then return ""
  return plaintext of item 1 of L
end tell'''
    r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        raise RuntimeError("lecture de la note impossible : " + r.stderr.strip()[:200])
    return r.stdout


def deposer(cfg, etat, note=True):
    ops = cfg.get("operations")
    if ops and os.path.exists(ops):
        with open(ops, encoding="utf-8") as f:
            csv = f.read()
        payload = {"csv": csv}
        # Soldes donnes par la banque a l'heure de la recuperation (ecrits par budget_sync.py).
        soldes = lire(os.path.join(DOSSIER, "soldes.json"), {})
        if soldes.get("at") and isinstance(soldes.get("soldes"), dict):
            payload["at"] = soldes["at"]
            payload["soldes"] = soldes["soldes"]
            payload["dates"] = soldes.get("dates", {})  # etiquette -> jour ou ce solde a ete lu
        h = empreinte(csv + json.dumps([payload.get("soldes"), payload.get("dates")], sort_keys=True) + str(payload.get("at")))
        if etat.get("operations") != h:
            rpc(cfg, "budget_mac_push", {"p_token": cfg["token"], "p_kind": "operations", "p_payload": payload})
            etat["operations"] = h
            log(f"Opérations déposées ({csv.count(chr(10))} lignes).")
    if not note or (dt.datetime.now().timestamp() - etat.get("note_lue", 0)) < 24 * 3600:
        return  # la note est relue une fois par jour (sans ouvrir Notes toutes les 10 minutes)
    etat["note_lue"] = dt.datetime.now().timestamp()
    try:
        texte = note_texte(cfg.get("note", "liquide"))
    except Exception as e:  # noqa: BLE001 - une note illisible ne bloque pas le reste
        log(str(e))
        return
    if texte.strip():
        h = empreinte(texte)
        if etat.get("note") != h:
            rpc(cfg, "budget_mac_push", {"p_token": cfg["token"], "p_kind": "liquide", "p_payload": {"text": texte}})
            etat["note"] = h
            log("Note « liquide » déposée.")


# ---------- Excel ----------
def nombre(x):
    try:
        return float(str(x).replace(",", "."))
    except ValueError:
        return x


def date_fr(s):
    try:
        return dt.datetime.strptime(s, "%d/%m/%Y")
    except ValueError:
        return s


def remplir_excel(cfg, demande):
    import openpyxl  # installé une fois : python3 -m pip install --user openpyxl
    tracker = cfg.get("tracker")
    if not tracker or not os.path.exists(tracker):
        return True, "Tracker introuvable sur le Mac : rien n'a été modifié."
    dossier, nom = os.path.split(tracker)
    if os.path.exists(os.path.join(dossier, "~$" + nom)):
        return False, "Excel est ouvert : réessai à l'heure suivante."
    p = demande["payload"]
    mois = p["month"]                                   # "2026-11"
    titre = mois[5:7] + mois[2:4] + " Appli"            # "1126 Appli", comme tes onglets « 1026 AI »
    sauv = cfg.get("sauvegardes") or dossier
    os.makedirs(sauv, exist_ok=True)
    copie = os.path.join(sauv, f"{os.path.splitext(nom)[0]} - avant {titre} - {dt.datetime.now():%Y-%m-%d %H%M%S}.xlsx")
    shutil.copy2(tracker, copie)
    wb = openpyxl.load_workbook(tracker)
    if titre in wb.sheetnames:
        ws = wb[titre]
    else:
        modeles = sorted([n for n in wb.sheetnames if re.fullmatch(r"\d{4} (AI|Appli)", n)], key=lambda n: (n[2:4], n[0:2]))
        if not modeles:
            return True, "Aucun onglet mensuel modèle (« MMAA AI ») trouvé : rien n'a été modifié."
        src = wb[modeles[-1]]
        ws = wb.copy_worksheet(src)
        ws.title = titre
        wb._sheets.remove(ws)
        wb._sheets.insert(wb._sheets.index(src) + 1, ws)
    ops, budgets = p.get("ops", []), p.get("budgets", [])
    derniere = max(ws.max_row, 3 + len(ops))
    for r in range(3, derniere + 1):
        for c in range(8, 14):
            ws.cell(r, c).value = None
    for i, (d, desc, cat, montant, source, via) in enumerate(ops):
        r = 3 + i
        ws.cell(r, 8).value = date_fr(d)
        ws.cell(r, 8).number_format = "DD/MM/YYYY"
        ws.cell(r, 9).value = desc
        ws.cell(r, 10).value = cat
        ws.cell(r, 11).value = nombre(montant)
        ws.cell(r, 12).value = source
        ws.cell(r, 13).value = via
    fin = max(103, 2 + len(ops))
    plage = re.compile(r"(\$[A-Z]{1,2}\$3:\$[A-Z]{1,2}\$)(\d+)")
    for row in ws.iter_rows():
        for cell in row:
            if isinstance(cell.value, str) and cell.value.startswith("="):
                cell.value = plage.sub(lambda m: m.group(1) + str(max(int(m.group(2)), fin)), cell.value)
    prevu = {n: nombre(v) for n, v in budgets}
    for r in range(1, ws.max_row + 1):
        item = ws.cell(r, 2).value
        if isinstance(item, str) and item in prevu and not str(ws.cell(r, 3).value or "").startswith("="):
            ws.cell(r, 3).value = prevu[item]
    ws.cell(1, 1).value = f"{p.get('label', mois)} - réel (envoyé depuis l'appli le {dt.datetime.now():%d/%m/%Y})"
    fd, tmp = tempfile.mkstemp(suffix=".xlsx", dir=dossier)
    os.close(fd)
    wb.save(tmp)
    os.replace(tmp, tracker)
    return True, f"Onglet « {titre} » rempli ({len(ops)} opérations). Copie de sécurité faite avant."


TRANCHES = ["cette nuit", "ce matin", "cet après-midi", "ce soir"]  # 0-6 h, 6-12 h, 12-18 h, 18-24 h


def tranche(d):
    return d.date().isoformat(), d.hour // 6


def derniere_synchro(etat):
    """Toutes les synchros comptent : celle de 8 h 30 (journal.txt de budget_sync.py) comme celles du bouton."""
    dates = [dt.datetime.fromisoformat(x) for x in etat.get("synchros_faites", [])]
    try:
        with open(JOURNAL) as f:
            for ligne in f:
                if "operation(s) ajoutee(s)" in ligne:
                    try:
                        dates.append(dt.datetime.strptime(ligne[:16], "%Y-%m-%d %H:%M"))
                    except ValueError:
                        pass
    except OSError:
        pass
    return max(dates) if dates else None


def synchroniser(cfg, etat):
    """La banque limite à 4 accès automatiques par jour : une synchro au plus par tranche de la journée."""
    maintenant = dt.datetime.now()
    der = derniere_synchro(etat)
    if der and tranche(der) == tranche(maintenant):
        h = (maintenant.hour // 6 + 1) * 6
        return True, (f"Déjà une synchro {TRANCHES[der.hour // 6]} (à {der:%H} h {der:%M}) : "
                      f"la prochaine est possible à partir de {'minuit' if h == 24 else str(h) + ' h'}.")
    r = subprocess.run([sys.executable, os.path.join(DOSSIER, "budget_sync.py"), "recuperer", "5"], capture_output=True, text=True, timeout=600)
    etat["synchros_faites"] = (etat.get("synchros_faites", []) + [maintenant.isoformat(timespec="minutes")])[-20:]
    if r.returncode != 0:
        return True, "La banque n'a pas répondu : " + (r.stderr or r.stdout).strip()[-200:]
    deposer(cfg, etat, note=False)
    return True, "Comptes mis à jour."


def traiter_demandes(cfg, etat):
    sync = None  # plusieurs appuis sur le bouton = une seule synchro
    for d in rpc(cfg, "budget_mac_requests", {"p_token": cfg["token"]}) or []:
        try:
            if d.get("kind") == "sync":
                sync = sync or synchroniser(cfg, etat)
                fini, resultat = sync
            else:
                fini, resultat = remplir_excel(cfg, d)
        except Exception as e:  # noqa: BLE001
            fini, resultat = True, f"Échec, rien n'a été modifié : {e}"[:400]
        log(resultat)
        if fini:
            rpc(cfg, "budget_mac_done", {"p_token": cfg["token"], "p_id": d["id"], "p_result": resultat})


def cmd_transferer_banques():
    cfg = lire(CONFIG, {})
    if not cfg.get("token"):
        sys.exit("Mac pas encore relié : lance « relier ».")
    s = lire(os.path.join(DOSSIER, "sessions.json"), {})
    # Libelles de comptes identiques a ceux du Mac (alias apres reconnexion), pour que le serveur range les operations pareil.
    alias = lire(os.path.join(DOSSIER, "comptes_alias.json"), {})
    f_pause = os.path.join(DOSSIER, "pause_banques.txt")
    pause = {l.strip() for l in open(f_pause, encoding="utf-8") if l.strip()} if os.path.exists(f_pause) else set()
    lib = lambda c: alias.get(c["uid"]) or c.get("etiquette") or f'{c.get("nom", "")} ...{c.get("iban_fin", "")}'
    banques = [{"aspsp": nom, "session_id": b.get("session_id"), "valid_until": b.get("valide_jusqua") or "",
                "accounts": [{"uid": c["uid"], "name": c.get("nom", ""), "last4": c.get("iban_fin", ""), "label": lib(c),
                              "currency": c.get("devise", ""), "type": c.get("type", "")} for c in b.get("comptes", [])]}
               for nom, b in s.get("banques", {}).items() if b.get("session_id") and nom not in pause]
    if not banques:
        sys.exit("Aucun accès bancaire trouvé dans sessions.json.")
    n = rpc(cfg, "budget_mac_bank_import", {"p_token": cfg["token"], "p_banks": banques})
    log(f"Accès bancaires confiés à l'appli : {n} banque(s) (" + ", ".join(f"{b['aspsp']} : {len(b['accounts'])} compte(s)" for b in banques) + ").")


def cmd_tout():
    cfg = lire(CONFIG, {})
    if not cfg.get("token"):
        sys.exit("Mac pas encore relié : lance « relier ».")
    etat = lire(ETAT, {})
    try:
        deposer(cfg, etat)
        traiter_demandes(cfg, etat)
    finally:
        ecrire(ETAT, etat)


if __name__ == "__main__":
    c = sys.argv[1] if len(sys.argv) > 1 else ""
    if c == "relier":
        cmd_relier(sys.argv[2:])
    elif c == "tout":
        cmd_tout()
    elif c == "transferer-banques":
        cmd_transferer_banques()
    elif c == "note":
        print(note_texte(lire(CONFIG, {}).get("note", "liquide")))
    else:
        print(__doc__)
