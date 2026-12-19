#!/usr/bin/env python3
"""Écrit un mois de l'appli dans le tracker Excel, sans IA et sans bibliothèque à installer.

On ne passe pas par openpyxl : il perd les deux graphiques du tracker et les notes des autres onglets.
On modifie directement le fichier .xlsx (une archive zip de fichiers XML) :
  - on recopie le dernier onglet mensuel (« MMAA AI » ou « MMAA Appli ») sous le nom « MMAA Appli » ;
  - on garde le haut de l'onglet (catégories, budget, réel, écart, ce qui a pesé sur le salaire) ;
  - on retire le bas propre à chaque mois (mouvements des poches, trésorerie, notes écrites à la main),
    puisque l'appli est la référence pour les soldes ;
  - opérations en H3:M (Date, Description, Category, Amount, Source, Finance par), budgets en colonne C ;
  - les formules se recalculent à l'ouverture (Excel, Numbers, Google Sheets).
Tout le reste du fichier (autres onglets, graphiques, notes) est recopié octet pour octet.

Test sur une copie : python3 excel_tracker.py tracker.xlsx demande.json sortie.xlsx
"""
import datetime as dt, html, io, json, os, re, shutil, sys, tempfile, unicodedata, uuid, zipfile
import xml.etree.ElementTree as ET

MODELE = re.compile(r"(\d{2})(\d{2}) (AI|Appli)")
MENSUEL = re.compile(r"(\d{2})(\d{2}) (AI|Appli|Prev)")
CELLULE = re.compile(r"<c\b([^>]*?)(?:/>|>(.*?)</c>)", re.S)
LIGNE = re.compile(r"<row\b([^>]*?)(?:/>|>(.*?)</row>)", re.S)
ATTR = re.compile(r'([\w:]+)="([^"]*)"')
PLAGE = re.compile(r"(\$([A-Z]{1,2})\$3:\$\2\$)(\d+)")
CH_FORMULE = re.compile(r"<f\b[^>]*?(?:/>|>.*?</f>)", re.S)


class Refus(Exception):
    """Le fichier n'a pas la forme attendue : on ne touche à rien."""


def col_num(lettres):
    n = 0
    for ch in lettres:
        n = n * 26 + ord(ch) - 64
    return n


def col_lettres(n):
    s = ""
    while n:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def attrs(s):
    return dict(ATTR.findall(s or ""))


def attrs_txt(d):
    return "".join(f' {k}="{v}"' for k, v in d.items())


def esc(t):
    return html.escape(str(t), quote=True)


def txt_inline(t):
    return f'<is><t xml:space="preserve">{esc(t)}</t></is>'


def textes(xml):
    xml = re.sub(r"<rPh\b.*?</rPh>", "", xml, flags=re.S)
    return html.unescape("".join(re.findall(r"<t\b[^>]*>(.*?)</t>", xml, re.S)))


def nombre(x):
    if isinstance(x, (int, float)):
        return float(x)
    try:
        return float(str(x).replace(" ", "").replace(" ", "").replace(",", "."))
    except ValueError:
        return None


def serie_date(s):
    """« 03/11/2026 » -> numéro de jour Excel ; None si ce n'est pas une date."""
    try:
        return (dt.datetime.strptime(str(s), "%d/%m/%Y") - dt.datetime(1899, 12, 30)).days
    except ValueError:
        return None


def euros(x):
    return f"{x:,.2f}".replace(",", " ").replace(".", ",") + " €"


SECTIONS = (("income", "revenus"), ("fixed", "fixes"), ("variable", "vie"), ("sinking", "poches"), ("saving", "epargne"))
MOTS_VIDES = {"poche", "fund", "fond", "fondo", "eur", "and", "the", "des", "les"}


def mots(t):
    t = "".join(ch for ch in unicodedata.normalize("NFD", str(t).lower()) if not unicodedata.combining(ch))
    return [w for w in re.findall(r"[a-z0-9][a-z0-9-]*", t) if len(w) >= 3 and w not in MOTS_VIDES]


def ressemblance(nom, libelle):
    """3 = même nom ; 2 = tous les mots du nom dans le libellé ; 1 = un mot en commun ; 0 = rien.
    Deux mots se ressemblent s'ils sont égaux ou commencent pareil sur 4 lettres (Vacanza / Vacation)."""
    a, b = mots(nom), mots(libelle)
    if not a or not b:
        return 0
    if a == b:
        return 3
    pareil = lambda x, y: x == y or (len(x) >= 4 and len(y) >= 4 and x[:4] == y[:4])
    communs = [x for x in a if any(pareil(x, y) for y in b)]
    return 2 if len(communs) == len(a) else 1 if communs else 0


class Feuille:
    """Les lignes d'un onglet : {ligne: {"a": attributs de la ligne, "c": {colonne: [attributs, contenu]}}}."""

    def __init__(self, xml, sst):
        i, j = xml.find("<sheetData"), xml.find("</sheetData>")
        if i < 0:
            raise Refus("onglet modèle illisible")
        k = xml.index(">", i)
        self.tete, self.pied = xml[:i], xml[j + len("</sheetData>"):] if j >= 0 else xml[k + 1:]
        if xml[k - 1] == "/":  # <sheetData/>
            corps = ""
        else:
            corps = xml[k + 1:j]
        self.sst, self.lignes = sst, {}
        for m in LIGNE.finditer(corps):
            a = attrs(m.group(1))
            r = int(a["r"])
            a.pop("spans", None)
            cells = {}
            for c in CELLULE.finditer(m.group(2) or ""):
                ca = attrs(c.group(1))
                ref = ca.pop("r")
                cells[col_num(re.match(r"[A-Z]+", ref).group())] = [ca, c.group(2) or ""]
            self.lignes[r] = {"a": a, "c": cells}

    def cell(self, r, c):
        return self.lignes.get(r, {"c": {}})["c"].get(c)

    def texte(self, r, c):
        x = self.cell(r, c)
        if not x:
            return ""
        a, inner = x
        if "<f" in inner:
            return ""
        if a.get("t") == "s":
            v = re.search(r"<v>(\d+)</v>", inner)
            return self.sst[int(v.group(1))] if v else ""
        if a.get("t") == "inlineStr":
            return textes(inner)
        v = re.search(r"<v>(.*?)</v>", inner, re.S)
        return html.unescape(v.group(1)) if v else ""

    def formule(self, r, c):
        x = self.cell(r, c)
        m = re.search(r"<f\b[^>]*>(.*?)</f>", x[1], re.S) if x else None
        return html.unescape(m.group(1)) if m else ""

    def style(self, r, c, defaut="0"):
        x = self.cell(r, c)
        return x[0].get("s", defaut) if x else defaut

    def poser(self, r, c, valeur, style=None):
        """valeur : str (texte), float (nombre) ou None (cellule vide, style gardé)."""
        ligne = self.lignes.setdefault(r, {"a": {"r": str(r)}, "c": {}})
        ancien = ligne["c"].get(c)
        a = {"s": style} if style is not None else ({"s": ancien[0]["s"]} if ancien and "s" in ancien[0] else {})
        if valeur is None:
            ligne["c"][c] = [a, ""]
        elif isinstance(valeur, str):
            a["t"] = "inlineStr"
            ligne["c"][c] = [a, txt_inline(valeur)]
        else:
            ligne["c"][c] = [a, f"<v>{repr(float(valeur)) if valeur != int(valeur) else int(valeur)}</v>"]

    def retirer(self, r, c):
        if r in self.lignes:
            self.lignes[r]["c"].pop(c, None)

    def xml(self):
        out, maxr, maxc = [], 1, 1
        for r in sorted(self.lignes):
            ligne = self.lignes[r]
            a = dict(ligne["a"])
            a["r"] = str(r)
            cells = []
            for c in sorted(ligne["c"]):
                ca, inner = ligne["c"][c]
                maxr, maxc = max(maxr, r), max(maxc, c)
                d = {"r": f"{col_lettres(c)}{r}", **{k: v for k, v in ca.items() if k != "r"}}
                cells.append(f"<c{attrs_txt(d)}>{inner}</c>" if inner else f"<c{attrs_txt(d)}/>")
            a = {"r": a.pop("r"), **a}
            out.append(f"<row{attrs_txt(a)}>{''.join(cells)}</row>" if cells else f"<row{attrs_txt(a)}/>")
        tete = re.sub(r'<dimension ref="[^"]*"/>', f'<dimension ref="A1:{col_lettres(maxc)}{maxr}"/>', self.tete)
        return f"{tete}<sheetData>{''.join(out)}</sheetData>{self.pied}"


def cle_mois(nom):
    m = MENSUEL.fullmatch(nom)
    return (int(m.group(2)), int(m.group(1))) if m else None


def placer_lignes(f, coupe, lignes):
    """Colonnes « Budgeted » (C) et « Actual » (D) comme dans les mois remplis à la main, avec les chiffres de l'appli :
    C = prévu, D = réel, F = part payée par le salaire (dépenses fixes et courantes). E (écart) et les totaux restent
    des formules. Chaque ligne de l'appli va dans la ligne du tableau qui lui ressemble le plus, dans la même section
    (revenus, fixes, courantes, poches, épargne) ; une ligne de l'appli sans équivalent prend une ligne restée libre
    (ex. « Voyage » à la place de « Voyage Bruxelles ») et lui donne son nom. Rend (lignes posées, hors tableau)."""
    rangs, section = {g: [] for _, g in SECTIONS}, None
    for r in sorted(f.lignes):
        if r < 3 or r >= coupe:
            continue
        a = f.texte(r, 1).strip().lower()
        if a:
            section = next((g for cle, g in SECTIONS if a.startswith(cle)), None)
            continue
        b = f.texte(r, 2).strip()
        if section and b and not b.lower().startswith("total") and f.cell(r, 4):
            rangs[section].append(r)
    poses, hors, touches = 0, {}, set()
    for _, g in SECTIONS:
        app = [l for l in lignes if l.get("groupe") == g and l.get("nom")]
        libres, places = list(rangs[g]), {}
        notes = sorted(((ressemblance(l["nom"], f.texte(r, 2)), -i, -j, i, r) for i, l in enumerate(app) for j, r in enumerate(libres)), reverse=True)
        for score, _, _, i, r in notes:
            if score and i not in places and r in libres:
                places[i] = r
                libres.remove(r)
        for i, l in enumerate(app):
            if i not in places and libres and (nombre(l.get("prevu")) or nombre(l.get("reel"))):
                places[i] = libres.pop(0)
        for r in libres:  # ligne du tableau sans équivalent ce mois-ci : vide
            for c in (3, 4, 6):
                if f.cell(r, c):
                    f.poser(r, c, None)
            touches.add(r)
        for i, l in enumerate(app):
            r = places.get(i)
            if r is None:
                if nombre(l.get("reel")):
                    hors[l["nom"]] = nombre(l.get("reel"))
                continue
            if f.texte(r, 2).strip() != str(l["nom"]).strip():
                f.poser(r, 2, str(l["nom"]))  # le nom de l'appli, pour que le mois suivant retrouve sa ligne
            f.poser(r, 3, nombre(l.get("prevu")) or 0.0)
            f.poser(r, 4, nombre(l.get("reel")) or 0.0)
            if g in ("fixes", "vie") and f.cell(r, 6):
                f.poser(r, 6, nombre(l.get("revenu")) or 0.0)
            touches.add(r)
            poses += 1
    # « moins dépenses courantes financées par le revenu », colonne prévu : ce qui n'est pas prévu sur une poche
    for r in sorted(f.lignes):
        if r < coupe and mots(f.texte(r, 2))[:3] == ["moins", "depenses", "courantes"] and not f.formule(r, 3):
            f.poser(r, 3, round(sum(nombre(l.get("prevu")) or 0 for l in lignes
                                    if l.get("groupe") in ("fixes", "vie") and not l.get("poche")), 2))
            touches.add(r)
    # les autres chiffres tapés à la main en C:F (propres au vieux mois) sont vidés, ainsi que les dates des libellés
    for r in sorted(f.lignes):
        libelle = f.texte(r, 2).strip()
        propre = re.sub(r"\s*\([^)]*\d{2}/\d{2}[^)]*\)", "", libelle)
        if 3 <= r < coupe and propre != libelle:
            f.poser(r, 2, propre)
        if 3 <= r < coupe and r not in touches:
            for c in range(3, 7):
                x = f.cell(r, c)
                if x and "<f" not in x[1] and "<v>" in x[1] and x[0].get("t") not in ("s", "inlineStr", "str"):
                    f.poser(r, c, None)
    return poses, hors


def ancien_placement(f, coupe, demande, ops, suivies):
    """Demandes sans « lignes » : budgets en colonne C, réel par les formules SUMIF sur les opérations."""
    # 2 bis. Une catégorie de l'appli sans ligne (ex. « Voyage ») prend la place d'une ligne de dépenses variables
    #        qui ne sert plus ce mois-ci (ex. « Voyage Bruxelles » : ni budget, ni opération), pour compter dans les totaux.
    budgets = {str(n).strip(): nombre(v) for n, v in (demande.get("budgets") or [])}
    cats_ops = {str((list(op) + [""] * 3)[2]) for op in ops}
    utiles = {n for n in budgets if budgets[n]} | cats_ops
    manquantes = sorted(n for n in (utiles & set(budgets)) - suivies if n and n not in ("Exclu - interne", "Income"))
    section, libres = "", []
    for r in sorted(f.lignes):
        if r < 3 or r >= coupe:
            continue
        if f.texte(r, 1).strip():
            section = f.texte(r, 1).strip().lower()
        crit = re.findall(r'SUMIF\(\$J\$3:\$J\$\d+,"([^"]*)"', f.formule(r, 4))
        if section.startswith("variable") and crit and crit[0] not in utiles:
            libres.append((r, crit[0]))
    for nom, (r, ancien) in zip(manquantes, libres):
        f.poser(r, 2, nom)
        for c in range(3, 7):
            x = f.cell(r, c)
            if x and "<f" in x[1]:
                x[1] = x[1].replace(f"&quot;{esc(ancien)}&quot;", f"&quot;{esc(nom)}&quot;").replace(f'"{esc(ancien)}"', f'"{esc(nom)}"')
        suivies.discard(ancien)
        suivies.add(nom)

    # 3. Colonne C = budgets de l'appli ; les autres chiffres tapés à la main en C:F (propres au vieux mois)
    #    sont vidés.
    poses = 0
    for r in sorted(f.lignes):
        if r < 3 or r >= coupe:
            continue
        item = f.texte(r, 2).strip()
        crit = re.findall(r'SUMIF\(\$J\$3:\$J\$\d+,"([^"]*)"', f.formule(r, 4))
        if item not in budgets and crit and crit[0] in budgets:
            item = crit[0]  # ex. « Poche commune Selma et Ulysse » suit la catégorie « Poche commune Fund »
        for c in range(3, 7):
            x = f.cell(r, c)
            if not x or "<f" in x[1] or x[0].get("t") in ("s", "inlineStr", "str"):
                continue
            if c == 3 and item in budgets and budgets[item] is not None:
                f.poser(r, c, budgets[item])
                poses += 1
            elif "<v>" in x[1]:
                f.poser(r, c, None)
        libelle = f.texte(r, 2).strip()
        propre = re.sub(r"\s*\([^)]*\d{2}/\d{2}[^)]*\)", "", libelle)
        if propre != libelle:
            f.poser(r, 2, propre)
    return poses


def construire(contenu, demande, aujourd_hui=None):
    """contenu : octets du tracker ; demande : {"month": "2026-11", "label", "ops", "budgets"}.
    Rend (octets du nouveau tracker, phrase pour l'appli). Lève Refus si quelque chose ne va pas."""
    aujourd_hui = aujourd_hui or dt.date.today()
    mois = demande["month"]
    if not re.fullmatch(r"\d{4}-\d{2}", mois or ""):
        raise Refus("mois illisible dans la demande")
    titre = f"{mois[5:7]}{mois[2:4]} Appli"
    cible = (int(mois[2:4]), int(mois[5:7]))
    z = zipfile.ZipFile(io.BytesIO(contenu))
    noms = z.namelist()
    lire = lambda n: z.read(n).decode("utf-8")
    wb, wb_rels, types = lire("xl/workbook.xml"), lire("xl/_rels/workbook.xml.rels"), lire("[Content_Types].xml")
    sst = []
    if "xl/sharedStrings.xml" in noms:
        sst = [textes(si) for si in re.findall(r"<si>(.*?)</si>", lire("xl/sharedStrings.xml"), re.S)]
    rels = {}
    for m in re.finditer(r"<Relationship\b[^>]*/>", wb_rels):
        a = attrs(m.group())
        t = a["Target"]
        rels[a["Id"]] = (t.lstrip("/") if t.startswith("/") else "xl/" + t, a["Type"])
    feuilles = []  # (nom, attributs, balise)
    for m in re.finditer(r"<sheet\b[^>]*/>", wb):
        a = attrs(m.group())
        feuilles.append((html.unescape(a["name"]), a, m.group()))
    par_nom = {n: rels[a["r:id"]][0] for n, a, _ in feuilles}

    modeles = [n for n, _, _ in feuilles if MODELE.fullmatch(n) and n != titre]
    if not modeles:
        raise Refus("aucun onglet mensuel modèle (« MMAA AI ») trouvé")
    modele = max(modeles, key=cle_mois)
    f = Feuille(lire(par_nom[modele]), sst)

    # 1. Où commence le bas propre à chaque mois (poches, trésorerie, notes) : on ne le garde pas.
    coupe = next((r for r in sorted(f.lignes) if f.texte(r, 1).strip().lower() == "mouvements des fonds"), None)
    coupe = coupe or max(f.lignes) + 1
    style_titre = f.style(3, 1, "0")
    r_comment = next((r for r in sorted(f.lignes) if f.texte(r, 1).strip().upper().startswith("COMMENT LIRE")), None)
    if r_comment:
        style_titre, style_note = f.style(r_comment, 1, style_titre), f.style(r_comment + 1, 1, "0")
    else:
        style_note = f.style(2, 9, "0")
    styles_ops = {c: f.style(3, c, "0") for c in range(8, 14)}
    maitres_retires = set()
    for r in sorted(f.lignes):
        for c in list(f.lignes[r]["c"]):
            if (r >= coupe and c <= 7) or (r >= 3 and 8 <= c <= 13):
                inner = f.lignes[r]["c"][c][1]
                si = re.search(r'<f\b[^>]*t="shared"[^>]*\bref="[^"]*"[^>]*si="(\d+)"', inner) or \
                    re.search(r'<f\b[^>]*t="shared"[^>]*si="(\d+)"[^>]*\bref="', inner)
                if si:
                    maitres_retires.add(si.group(1))
                f.retirer(r, c)
        if not f.lignes[r]["c"] and r >= coupe:
            del f.lignes[r]
    for r, ligne in f.lignes.items():
        for ca, inner in ligne["c"].values():
            m = re.search(r'<f\b[^>]*t="shared"[^>]*si="(\d+)"', inner)
            if m and m.group(1) in maitres_retires and "ref=" not in inner:
                raise Refus("formule partagée coupée dans l'onglet modèle")

    ops = demande.get("ops") or []
    fin = max(103, 2 + len(ops))

    # 2. Formules : plages étendues aux opérations, anciens résultats retirés (recalcul à l'ouverture).
    suivies = set()
    for r, ligne in f.lignes.items():
        for c, x in ligne["c"].items():
            ca, inner = x
            if "<f" not in inner:
                continue
            fm = CH_FORMULE.search(inner).group()
            fm = PLAGE.sub(lambda m: m.group(1) + str(max(int(m.group(3)), fin)), fm)
            x[1] = fm
            ca.pop("t", None)
            suivies.update(re.findall(r'SUMIFS?\([^)]*?\$J\$3:\$J\$\d+,"([^"]*)"', html.unescape(fm)))

    # 2 bis / 3. Colonnes prévu / réel. Les demandes d'avant (sans « lignes ») gardent l'ancienne façon de faire.
    lignes = demande.get("lignes")
    if lignes:
        poses, hors_lignes = placer_lignes(f, coupe, lignes)
    else:
        poses = ancien_placement(f, coupe, demande, ops, suivies)

    # 4. Les opérations du mois.
    hors = {}
    for i, op in enumerate(ops):
        d, desc, cat, montant, source, via = (list(op) + [""] * 6)[:6]
        r = 3 + i
        serie, mt = serie_date(d), nombre(montant)
        f.poser(r, 8, float(serie) if serie is not None else str(d), styles_ops[8])
        f.poser(r, 9, str(desc), styles_ops[9])
        f.poser(r, 10, str(cat), styles_ops[10])
        f.poser(r, 11, mt if mt is not None else str(montant), styles_ops[11])
        f.poser(r, 12, str(source), styles_ops[12])
        f.poser(r, 13, str(via), styles_ops[13])
        if not lignes and cat not in suivies and cat != "Exclu - interne" and mt is not None:
            hors[cat] = hors.get(cat, 0) + mt
    if lignes:
        hors = hors_lignes

    # 5. Titre et petit mode d'emploi en bas.
    f.poser(1, 1, f"{demande.get('label') or mois} - réel (rempli par l'appli le {aujourd_hui:%d/%m/%Y})")
    r = max(r for r in f.lignes if r < coupe) + 2
    notes = [f"Onglet rempli automatiquement par l'appli ({len(ops)} opérations). L'appli reste la référence.",
             "Colonne C = dépense prévue (budget de l'appli), D = dépense réelle, E = écart (positif = moins dépensé "
             "que prévu), F = ce qui a vraiment pesé sur le salaire (le reste a été payé par les poches).",
             "Les soldes des poches et des comptes sont suivis dans l'appli."]
    if hors:
        notes.append("Sans ligne dans le tableau (donc hors totaux) : "
                     + ", ".join(f"{k or 'sans catégorie'} {euros(v)}" for k, v in sorted(hors.items())) + ".")
    f.poser(r, 1, "COMMENT LIRE CET ONGLET", style_titre)
    for k, n in enumerate(notes, 1):
        f.poser(r + k, 1, n, style_note)

    # 6. L'onglet : sans les notes du vieux mois, sans « onglet sélectionné », avec un identifiant neuf.
    xml = f.xml()
    xml = re.sub(r"<legacyDrawing\b[^>]*/>", "", xml)
    xml = re.sub(r'\s+tabSelected="1"', "", xml)
    xml = re.sub(r'xr:uid="\{[^}]*\}"', f'xr:uid="{{{str(uuid.uuid4()).upper()}}}"', xml, count=1)
    if re.search(r'\br:id="', xml):
        raise Refus("l'onglet modèle contient un objet non pris en charge (image, tableau, lien)")
    ET.fromstring(xml.encode())  # vérification : XML bien formé

    # 7. Le classeur : nouvel onglet (ou remplacement de « MMAA Appli »), recalcul à l'ouverture.
    retirer = set()
    if titre in par_nom:
        partie = par_nom[titre]
        rel_feuille = posixpath_rels(partie)
        if rel_feuille in noms:
            retirer.add(rel_feuille)
        action = "mis à jour"
    else:
        k = 1 + max(int(m) for m in re.findall(r"xl/worksheets/sheet(\d+)\.xml$", "\n".join(noms), re.M))
        partie = f"xl/worksheets/sheet{k}.xml"
        rid = "rId" + str(1 + max(int(x[3:]) for x in rels if re.fullmatch(r"rId\d+", x)))
        wb_rels = wb_rels.replace("</Relationships>",
                                  f'<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{k}.xml"/></Relationships>')
        types = types.replace("</Types>", f'<Override PartName="/{partie}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
        avant = [i for i, (n, _, _) in enumerate(feuilles) if cle_mois(n) and cle_mois(n) <= cible]
        pos = (max(avant) + 1) if avant else len(feuilles)
        sid = 1 + max(int(a["sheetId"]) for _, a, _ in feuilles)
        balise = f'<sheet name="{esc(titre)}" sheetId="{sid}" r:id="{rid}"/>'
        if pos < len(feuilles):
            wb = wb.replace(feuilles[pos][2], balise + feuilles[pos][2], 1)
        else:
            wb = wb.replace("</sheets>", balise + "</sheets>", 1)
        decale = lambda m: f'{m.group(1)}="{int(m.group(2)) + (1 if int(m.group(2)) >= pos else 0)}"'
        wb = re.sub(r'(localSheetId)="(\d+)"', decale, wb)
        wb = re.sub(r'(activeTab|firstSheet)="(\d+)"', decale, wb)
        action = "créé"
    # le calcul mémorisé est jeté : Excel recalcule tout à l'ouverture
    for rid_c, (cible_c, typ) in rels.items():
        if typ.endswith("/calcChain"):
            retirer.add(cible_c)
            wb_rels = re.sub(rf'<Relationship\b[^>]*Id="{rid_c}"[^>]*/>', "", wb_rels)
            types = re.sub(rf'<Override PartName="/{re.escape(cible_c)}"[^>]*/>', "", types)
    if "<calcPr" in wb:
        wb = re.sub(r"<calcPr\b([^>]*?)\s*/>", lambda m: "<calcPr" + re.sub(r'\s*fullCalcOnLoad="[^"]*"', "", m.group(1)) + ' fullCalcOnLoad="1"/>', wb, count=1)
    else:
        wb = wb.replace("</workbook>", '<calcPr fullCalcOnLoad="1"/></workbook>')
    for x in (wb, wb_rels, types):
        ET.fromstring(x.encode())

    neufs = {"xl/workbook.xml": wb, "xl/_rels/workbook.xml.rels": wb_rels, "[Content_Types].xml": types, partie: xml}
    sortie = io.BytesIO()
    with zipfile.ZipFile(sortie, "w", zipfile.ZIP_DEFLATED) as out:
        for info in z.infolist():
            if info.filename in retirer or info.filename in neufs:
                if info.filename in neufs:
                    out.writestr(info, neufs.pop(info.filename).encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
                continue
            out.writestr(info, z.read(info.filename))
        for n, x in neufs.items():
            out.writestr(n, x.encode("utf-8"))
    phrase = f"Onglet « {titre} » {action} ({len(ops)} opérations, {poses} budgets)."
    if hors:
        phrase += " Sans ligne dans l'onglet : " + ", ".join(sorted(k or "sans catégorie" for k in hors)) + "."
    return sortie.getvalue(), phrase


def posixpath_rels(partie):
    d, n = partie.rsplit("/", 1)
    return f"{d}/_rels/{n}.rels"


def ecrire_dans_tracker(tracker, sauvegardes, demande):
    """Rend (fini, phrase). fini=False : à réessayer plus tard (fichier ouvert dans Excel)."""
    if not tracker or not os.path.exists(tracker):
        return True, "Tracker introuvable sur le Mac : rien n'a été modifié."
    dossier, nom = os.path.split(tracker)
    if os.path.exists(os.path.join(dossier, "~$" + nom)):
        return False, "Excel est ouvert : réessai dans 10 minutes."
    avant = os.stat(tracker).st_mtime
    with open(tracker, "rb") as fh:
        contenu = fh.read()
    try:
        neuf, phrase = construire(contenu, demande)
    except Refus as e:
        return True, f"Rien n'a été modifié : {e}."
    titre = f"{demande['month'][5:7]}{demande['month'][2:4]} Appli"
    sauv = sauvegardes or dossier
    os.makedirs(sauv, exist_ok=True)
    shutil.copy2(tracker, os.path.join(sauv, f"{os.path.splitext(nom)[0]} - avant {titre} - {dt.datetime.now():%Y-%m-%d %H%M%S}.xlsx"))
    if os.stat(tracker).st_mtime != avant or os.path.exists(os.path.join(dossier, "~$" + nom)):
        return False, "Le tracker vient de changer : réessai dans 10 minutes."
    fd, tmp = tempfile.mkstemp(suffix=".xlsx", dir=dossier)
    with os.fdopen(fd, "wb") as fh:
        fh.write(neuf)
    os.replace(tmp, tracker)
    return True, phrase + " Copie de sécurité faite avant."


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    with open(sys.argv[1], "rb") as fh:
        b = fh.read()
    with open(sys.argv[2], encoding="utf-8") as fh:
        dem = json.load(fh)
    neuf, msg = construire(b, dem)
    with open(sys.argv[3], "wb") as fh:
        fh.write(neuf)
    print(msg)
