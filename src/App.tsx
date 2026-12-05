import { useState, useEffect, useRef } from "react";
import BarcodeScanner from "./BarcodeScanner";

// ============================================================
// MA BIBLIOTHÈQUE — V2.5
// Cataloguer ses livres : scan, ISBN, recherche par titre,
// fiches détaillées, notes personnelles, collection persistante.
// ============================================================

// Type décrivant un livre tel qu'on veut l'utiliser dans NOTRE app.
// Ce n'est pas le format brut de l'API : on le "mappe" (transforme)
// pour ne garder que ce qui nous intéresse.
type Book = {
  isbn: string;
  title: string;
  author: string;
  year: string;
  publisher: string;
  pages: string;
  coverUrl: string | null;
  subjects: string[];
  description: string;
  personalNote?: string; // optionnel : les livres sauvegardés avant
                         // ce champ n'en ont pas (migration douce)
};

// Un résultat de recherche : une fiche résumée par l'API.
// Plus pauvre qu'une fiche complète, mais suffisante pour choisir.
type SearchResult = {
  key: string;          // identifiant unique du doc dans l'API
  title: string;
  author: string;
  year: string;
  publisher: string;
  coverUrl: string | null;
  isbn: string | null;  // pour pouvoir ouvrir la fiche complète ensuite
};

// Mini-couverture d'un résultat de recherche.
// Uniformisation des couvertures (option 3, déc. 2026) : on montre
// d'abord la couverture de l'ÉDITION EXACTE que le bouton « Voir »
// ouvrira — le service covers.openlibrary.org accepte une clé ISBN
// directement dans l'URL d'image (zéro requête API, le navigateur
// charge l'image comme n'importe quelle balise <img>). Si cette
// édition n'a pas de couverture, l'image 404 : onError bascule sur
// le repli work (cover_i / cover_edition_key de la recherche), puis
// sur le placeholder ambre. Résultat : liste et fiche lisent la
// même source — la couverture de l'édition, pas celle de l'œuvre.
function ResultCover({ isbn, workCoverUrl, title }: {
  isbn: string | null;
  workCoverUrl: string | null;
  title: string;
}) {
  // Index du candidat en cours DANS CETTE LIGNE uniquement : chaque
  // résultat gère sa propre chaîne de repli, indépendamment des autres.
  const [candidate, setCandidate] = useState(0);

  const candidates = [
    isbn ? `https://covers.openlibrary.org/b/isbn/${isbn}-S.jpg` : null,
    workCoverUrl,
  ].filter((c): c is string => c !== null);

  // Tous les candidats ont échoué → placeholder ambre.
  if (candidate >= candidates.length) {
    return (
      <div className="w-10 h-14 rounded bg-amber-100 border border-amber-200
                      flex items-center justify-center">
        📚
      </div>
    );
  }

  return (
    <img
      src={candidates[candidate]}
      alt={`Couverture de ${title}`}
      className="w-10 h-14 object-cover rounded"
      onError={() => setCandidate(candidate + 1)}
    />
  );
}

// Pagination paresseuse (spec « Afficher plus », déc. 2026) :
// PAGE_SIZE = ce qu'un clic révèle ; FETCH_SIZE = ce qu'une requête
// OL charge d'un coup (2 lots d'avance : le 2e clic est instantané).
const PAGE_SIZE = 12;
const FETCH_SIZE = 24;

export default function App() {
  // ============================================================
  // PARTIE 1 : L'ÉTAT DE L'APPLICATION
  // ============================================================
  const [isbn, setIsbn] = useState(""); // ce que l'utilisateur tape (mode ISBN)
  const [book, setBook] = useState<Book | null>(null); // le livre affiché en fiche
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [errorMsg, setErrorMsg] = useState("");

  const [collection, setCollection] = useState<Book[]>(() => {
    // Version "paresseuse" : ce code ne s'exécute qu'une seule
    // fois, au premier rendu. On lit le localStorage, et s'il
    // est vide ou corrompu, on retombe sur un tableau vide.
    try {
      const raw = localStorage.getItem("collection");
      return raw ? JSON.parse(raw) : [];
    } catch {
      return []; // données corrompues → repartir de zéro proprement
    }
  });

  const [scannerOpen, setScannerOpen] = useState(false);

  const [results, setResults] = useState<SearchResult[]>([]);
  const [query, setQuery] = useState(""); // le texte tapé (mode titre)
  const [mode, setMode] = useState<"isbn" | "title">("isbn"); // quel onglet
  const [searched, setSearched] = useState(false); // a-t-on déjà cherché ?

  // ---- 1 ter. PAGINATION PARESSEUSE --------------------------
  // Trois états qui vivent ENSEMBLE :
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE); // combien d'éléments de results sont affichés
  const [totalResults, setTotalResults] = useState(0);          // numFound renvoyé par l'API (le catalogue total)
  const [loadedPage, setLoadedPage] = useState(1);             // dernière page OL déjà chargée
  const [loadingMore, setLoadingMore] = useState(false);      // un lot est-il en vol ?

  // ---- 1 quater. MÉMOIRE DE DÉFILEMENT ------------------------
  // Ouvrir une fiche cache la liste : le navigateur, privé de la
  // hauteur de page, remonte le défilement à zéro. On photographie
  // la position AVANT l'ouverture pour la restituer à la fermeture.
  const savedScrollRef = useRef<number | null>(null);

  // Restitution : quand la fiche se referme, la liste repeint PUIS
  // on redescend. requestAnimationFrame attend ce repeint : sans lui,
  // le scrollTo s'exécuterait avant que la hauteur de page soit
  // rétablie, et le navigateur l'ignorerait.
  useEffect(() => {
    if (book === null && savedScrollRef.current !== null) {
      const y = savedScrollRef.current;
      savedScrollRef.current = null;
      requestAnimationFrame(() => window.scrollTo({ top: y }));
    }
  }, [book]);

  // Quel espace afficher : la recherche, ou la collection
  const [view, setView] = useState<"search" | "collection">("search");

  // Message de confirmation transitoire ("✓ ajouté")
  const [toast, setToast] = useState<string | null>(null);

  // Texte de filtre dans la collection
  const [collectionFilter, setCollectionFilter] = useState("");

  // ---- 1 bis. PERSISTANCE ---------------------------------
  // useEffect dit à React : "après chaque rendu, SI collection
  // a changé depuis la dernière fois, exécute-moi cette fonction."
  // On déclare UNE FOIS la sauvegarde, et elle s'applique à
  // TOUTES les modifications futures de collection.
  useEffect(() => {
    localStorage.setItem("collection", JSON.stringify(collection));
  }, [collection]); // <- la liste de dépendances : ce qui déclenche

  // ============================================================
  // PARTIE 2 : RECHERCHE PAR ISBN (Open Library)
  // ============================================================
  async function searchBook(rawIsbn: string) {
    const cleanIsbn = rawIsbn.replace(/[-\s]/g, "");

    if (!/^\d{10}$|^\d{13}$/.test(cleanIsbn)) {
      setStatus("error");
      setErrorMsg("Un ISBN contient 10 ou 13 chiffres (ex. 9782070413119).");
      return;
    }

    setStatus("loading");
    setErrorMsg("");
    setBook(null);
    // NB : on NE VIDE PAS `results` ici — la liste des résultats
    // survit à l'ouverture d'une fiche (pour pouvoir y revenir).

    try {
      // Requête 1 : le livre
      const res = await fetch(
        `https://openlibrary.org/isbn/${cleanIsbn}.json`
      );

      if (!res.ok) {
        if (res.status === 404) {
          // OL ne connaît pas ce livre (ex. ISBN 9782370736628).
          // Dernier recours : construire toute la fiche depuis Google Books.
          const gb = await bookFromGoogleBooks(cleanIsbn);
          if (gb) {
            setBook(gb);
            setStatus("idle");
            return;
          }
        }
        throw new Error(
          res.status === 404
            ? "Aucun livre trouvé pour cet ISBN (ni Open Library, ni Google Books)."
            : `L'API a répondu avec le code ${res.status}.`
        );
      }

      const data = await res.json();

      // Requête 2 : le nom de l'auteur (donnée morcelée dans l'API).
      // Trois chances de le trouver, de la plus directe à la plus large :
      // 1. le record ISBN liste l'auteur directement (cas le plus courant)
      // 2. sinon, l'auteur vit dans le "work" parent — ex. 9782351786444
      //    ("Dans la forêt", Gallmeister) où le record ISBN n'a PAS authors
      // 3. en dernier recours, la recherche par ISBN donne author_name en texte
      let author = "Auteur inconnu";
      let authorKey = data.authors?.[0]?.key ?? null;

      if (!authorKey && data.works?.[0]?.key) {
        // Le record ISBN ne connaît pas l'auteur : demander au work parent.
        // Dans le work, l'auteur est sous authors[0].author.key (un niveau
        // de plus que dans le record ISBN).
        try {
          const workRes = await fetch(
            `https://openlibrary.org${data.works[0].key}.json`
          );
          if (workRes.ok) {
            const workData = await workRes.json();
            authorKey =
              workData.authors?.[0]?.author?.key ??
              workData.authors?.[0]?.key ??
              null;
          }
        } catch {
          // échec réseau sur le work : on tente quand même le repli final
        }
      }

      if (authorKey) {
        const authorRes = await fetch(
          `https://openlibrary.org${authorKey}.json`
        );
        if (authorRes.ok) {
          const authorData = await authorRes.json();
          author = authorData.name ?? author;
        }
      }

      if (author === "Auteur inconnu") {
        // Dernier repli : l'API de recherche retrouve l'auteur par ISBN
        try {
          const searchRes = await fetch(
            `https://openlibrary.org/search.json?isbn=${cleanIsbn}&fields=author_name&limit=1`
          );
          if (searchRes.ok) {
            const searchData = await searchRes.json();
            author = searchData.docs?.[0]?.author_name?.[0] ?? author;
          }
        } catch {
          // même en échec, on garde la fiche avec "Auteur inconnu"
        }
      }

      // description (string OU objet { value: ... } selon l'API)
      const rawDesc = data.description;
      const description =
        typeof rawDesc === "string" ? rawDesc : (rawDesc?.value ?? "");

      const found: Book = {
        isbn: cleanIsbn,
        title: data.title ?? "Titre inconnu",
        author,
        year: data.publish_date ?? "—",
        publisher: data.publishers?.[0] ?? "—",
        pages: data.number_of_pages ? `${data.number_of_pages} pages` : "—",
        coverUrl: data.covers?.[0]
          ? `https://covers.openlibrary.org/b/id/${data.covers[0]}-M.jpg`
          : null,
        subjects: data.subjects ?? [],
        description,
      };

      setBook(await enrichFromGoogleBooks(found));
      setStatus("idle");
    } catch (err) {
      setStatus("error");
      setErrorMsg(
        err instanceof Error ? err.message : "Une erreur inattendue est survenue."
      );
    }
  }

  // ============================================================
  // PARTIE 2 ter : ENRICHISSEMENT GOOGLE BOOKS (backup)
  // ============================================================
  // Open Library reste la source primaire. Google Books sert à deux choses :
  // 1. COMBLER les trous d'une fiche OL incomplète (enrichFromGoogleBooks)
  // 2. REMPLACER OL quand il ne connaît pas du tout le livre
  //    (bookFromGoogleBooks — ex. ISBN 9782370736628)
  // L'ISBN sert de clé de jointure entre les deux bases. Les données OL,
  // l'isbn et la note perso ne sont jamais écrasées.

  // Requête GB brute : renvoie volumeInfo si Google Books connaît cet
  // ISBN, sinon null. Toutes les erreurs (quota, réseau, livre absent)
  // se résorbent en null — les appelants décident quoi en faire.
  async function fetchGoogleBooksInfo(isbn: string): Promise<any | null> {
    try {
      // Clé API Google Books optionnelle, définie dans le fichier .env
      // du projet (VITE_GOOGLE_BOOKS_API_KEY=...). Sans clé : quota
      // anonyme, partagé par IP — vite épuisé (429). Avec clé : ~1000
      // requêtes/jour rien qu'à nous.
      const gbKey = import.meta.env.VITE_GOOGLE_BOOKS_API_KEY as string | undefined;

      const res = await fetch(
        // country=US : sans pays explicite, l'API GB renvoie 403
        // "Cannot determine user location" quand elle ne géolocalise pas
        // l'IP appelante — et ce 403 sans en-têtes CORS se lit côté
        // navigateur comme un "Failed to fetch". Problème documenté.
        `https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}&maxResults=1&country=US` +
        (gbKey ? `&key=${gbKey}` : "")
      );
      if (!res.ok) return null; // quota atteint ou API indisponible
      const data = await res.json();
      // q=isbn:... peut renvoyer zéro résultat (GB ne connaît pas le livre)
      return data.items?.[0]?.volumeInfo ?? null;
    } catch {
      return null; // échec réseau
    }
  }

  // Construit une fiche COMPLÈTE depuis Google Books seul.
  // Utilisé quand OL répond 404 : GB devient alors la source principale.
  async function bookFromGoogleBooks(isbn: string): Promise<Book | null> {
    const info = await fetchGoogleBooksInfo(isbn);
    if (!info) return null;
    return {
      isbn,
      title: info.title ?? "Titre inconnu",
      author: info.authors?.[0] ?? "Auteur inconnu",
      year: info.publishedDate ?? "—",
      publisher: info.publisher ?? "—",
      pages: info.pageCount ? `${info.pageCount} pages` : "—",
      coverUrl: info.imageLinks?.thumbnail
        ? info.imageLinks.thumbnail.replace("http://", "https://")
        : null,
      subjects: info.categories ?? [],
      description: info.description ?? "",
    };
  }

  async function enrichFromGoogleBooks(book: Book): Promise<Book> {
    // Qu'est-ce qui manque ? Si rien : on n'appelle même pas l'API,
    // pour épargner le quota (~1000 requêtes/jour sans clé).
    const needsAuthor = book.author === "Auteur inconnu";
    const needsYear = book.year === "—";
    const needsPublisher = book.publisher === "—";
    const needsPages = book.pages === "—";
    const needsCover = book.coverUrl === null;
    const needsDescription = book.description === "";
    const needsSubjects = book.subjects.length === 0;

    if (
      !needsAuthor && !needsYear && !needsPublisher && !needsPages &&
      !needsCover && !needsDescription && !needsSubjects
    ) {
      return book; // fiche déjà complète : rien à faire
    }

    const info = await fetchGoogleBooksInfo(book.isbn);
    if (!info) return book; // GB indisponible ou ne connaît pas ce livre

    // Spread de book PUIS écrasements conditionnels : les champs OL
    // restent par défaut, seuls les trous sont comblés par GB.
    return {
      ...book,
      author: needsAuthor ? (info.authors?.[0] ?? book.author) : book.author,
      year: needsYear ? (info.publishedDate ?? book.year) : book.year,
      publisher: needsPublisher ? (info.publisher ?? book.publisher) : book.publisher,
      pages: needsPages
        ? (info.pageCount ? `${info.pageCount} pages` : book.pages)
        : book.pages,
      coverUrl: needsCover
        ? (info.imageLinks?.thumbnail
            ? info.imageLinks.thumbnail.replace("http://", "https://")
            : null)
        : book.coverUrl,
      description: needsDescription ? (info.description ?? "") : book.description,
      subjects: needsSubjects ? (info.categories ?? []) : book.subjects,
    };
  }

  // ============================================================
  // PARTIE 2 bis : RECHERCHE PAR TITRE/AUTEUR (search API)
  // ============================================================
  // Mapping doc OL → SearchResult (+ masquage des résultats sans ISBN :
  // notre fiche est clavée sur l'ISBN, un résultat sans ISBN est une
  // impasse). Partagé entre la recherche initiale et les lots suivants.
  function mapDocs(docs: any[]): SearchResult[] {
    const mapped: SearchResult[] = docs.map((doc: any) => ({
      key: doc.key,
      title: doc.title ?? "Titre inconnu",
      author: doc.author_name?.[0] ?? "Auteur inconnu",
      year: doc.first_publish_year ? `${doc.first_publish_year}` : "—",
      publisher: doc.publisher?.[0] ?? "—",
      // Cascade de couvertures SANS requête supplémentaire :
      // 1. cover_i : l'ID de couverture (cas courant)
      // 2. sinon cover_edition_key : la clé de l'édition qui porte
      //    une couverture — gratuit aussi, il suffit de la demander
      //    dans fields= (le même piège que isbn !)
      coverUrl: doc.cover_i
        ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-S.jpg`
        : doc.cover_edition_key
          ? `https://covers.openlibrary.org/b/olid/${doc.cover_edition_key}-S.jpg`
          : null,
      isbn: Array.isArray(doc.isbn)
        ? (doc.isbn[0] ?? null)
        : (typeof doc.isbn === "string" ? doc.isbn : null),
    }));
    return mapped.filter((r) => r.isbn !== null);
  }

  async function searchByTitle(rawQuery: string) {
    const q = rawQuery.trim();
    if (q.length < 2) {
      setStatus("error");
      setErrorMsg("Tape au moins 2 caractères pour lancer une recherche.");
      return;
    }

    setStatus("loading");
    setErrorMsg("");
    setResults([]);
    setBook(null);
    setSearched(true);
    // Nouvelle recherche = pagination remise à zéro
    setVisibleCount(PAGE_SIZE);
    setTotalResults(0);
    setLoadedPage(1);

    try {
      // encodeURIComponent : indispensable pour que les espaces et
      // accents d'une recherche soient transmis proprement dans l'URL.
      // ⚠️ fields= est OBLIGATOIRE : sans lui, l'API ne renvoie pas isbn.
      // limit=FETCH_SIZE : on charge 2 lots d'avance, page=1 explicite.
      const res = await fetch(
        `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=${FETCH_SIZE}&page=1` +
        `&fields=key,title,author_name,first_publish_year,publisher,cover_i,cover_edition_key,isbn`
      );

      if (!res.ok) {
        throw new Error(`L'API a répondu avec le code ${res.status}.`);
      }

      const data = await res.json();

      // numFound = taille du catalogue TOTAL pour cette requête,
      // y compris ce qu'on n'a pas encore chargé.
      setTotalResults(data.numFound ?? 0);
      setResults(mapDocs(data.docs));
      setStatus("idle");
    } catch (err) {
      setStatus("error");
      setErrorMsg(
        err instanceof Error ? err.message : "Une erreur inattendue est survenue."
      );
    }
  }

  // « Afficher plus » : deux missions dans l'ordre.
  // 1. RÉVÉLER : montrer les 12 suivants DU LOT DÉJÀ CHARGÉ (instantané)
  // 2. RAVITAILLER : si le lot est épuisé, charger la page OL suivante
  //    en arrière-plan — on ne paie une requête que quand c'est nécessaire.
  async function loadMoreResults() {
    const nextVisible = visibleCount + PAGE_SIZE;
    setVisibleCount(nextVisible);

    // Lot déjà chargé ? Révélation locale, zéro requête.
    if (nextVisible <= results.length) return;
    // Catalogue épuisé ? Rien à charger non plus.
    if (results.length >= totalResults) return;
    // Requête déjà en vol ? On ignore les doubles clics.
    if (loadingMore) return;

    setLoadingMore(true);
    try {
      const res = await fetch(
        `https://openlibrary.org/search.json?q=${encodeURIComponent(query.trim())}&limit=${FETCH_SIZE}&page=${loadedPage + 1}` +
        `&fields=key,title,author_name,first_publish_year,publisher,cover_i,cover_edition_key,isbn`
      );
      if (res.ok) {
        const data = await res.json();
        // Anti-doublon défensif : le catalogue OL bouge, deux pages
        // peuvent se chevaucher — on n'ajoute que les nouveaux.
        const dejaLa = new Set(results.map((r) => r.key));
        const nouveaux = mapDocs(data.docs).filter((r) => !dejaLa.has(r.key));
        setResults([...results, ...nouveaux]);
        setLoadedPage(loadedPage + 1);
      }
      // res pas ok : on garde l'affichage tel quel, un nouveau clic retentera
    } catch {
      // échec réseau : idem, pas de blocage de l'interface
    } finally {
      setLoadingMore(false);
    }
  }

  // ============================================================
  // PARTIE 3 : GESTION DE LA COLLECTION
  // ============================================================

  // Le livre est-il déjà dans la collection ? (détection de doublon)
  function isInCollection(isbn: string): boolean {
    return collection.some((x) => x.isbn === isbn);
  }

  function addToCollection(b: Book) {
    if (isInCollection(b.isbn)) {
      setToast(`ℹ️ « ${b.title} » est déjà dans ta collection`);
      setTimeout(() => setToast(null), 3000);
      return;
    }
    setCollection([...collection, b]);
    setToast(`✓ « ${b.title} » ajouté à ta collection`);
    setTimeout(() => setToast(null), 3000);
    setBook(null); // on referme la fiche : l'action est faite, visible en bas
  }

  function removeFromCollection(isbn: string) {
    // "filter" garde les éléments qui satisfont la condition.
    // Ici : garde tous les livres SAUF celui dont l'isbn correspond.
    setCollection(collection.filter((x) => x.isbn !== isbn));
  }

  // METTRE À JOUR les notes d'un livre de la collection.
  // Une MUTATION : on ne modifie pas la liste, on la remplace
  // par une version où UN seul livre a changé.
  function updateNote(isbn: string, note: string) {
    setCollection(
      collection.map((x) =>
        x.isbn === isbn ? { ...x, personalNote: note } : x
      )
    );
  }

  // ---- 3 bis. DÉRIVÉ : la collection filtrée ----------------
  // Recalculée à chaque rendu (jamais stockée : règle d'or React,
  // on ne stocke pas ce qui peut être recalculé).
  // Insensible à la casse, cherche dans le titre ET l'auteur.
  const filteredCollection = collection.filter((b) => {
    const f = collectionFilter.trim().toLowerCase();
    if (f === "") return true; // filtre vide → tout s'affiche
    const haystack = `${b.title} ${b.author}`.toLowerCase();
    return haystack.includes(f);
  });

  // ============================================================
  // PARTIE 4 : L'INTERFACE
  // ============================================================
  return (
    <div className="min-h-screen bg-stone-50 text-stone-900">
      <div className="max-w-2xl mx-auto px-4 py-10">

        {/* ============================================================
            SECTION 1 : EN-TÊTE DE LA PAGE
            ============================================================ */}
        <header className="mb-8">
          <h1 className="text-3xl font-bold tracking-tight">
            📚 Ma Bibliothèque
          </h1>
          <p className="text-stone-500 mt-1">
            Scanne, tape un ISBN, ou cherche par titre — et construis ta collection.
          </p>
        </header>

        {/* ============================================================
            SECTION 2 : NAVIGATION PRINCIPALE (les deux espaces)
            Changer d'espace ferme la fiche ouverte.
            ============================================================ */}
        <nav className="flex gap-2 mb-6 border-b border-stone-200 pb-3">
          <button
            onClick={() => { setView("search"); setBook(null); }}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              view === "search"
                ? "bg-stone-900 text-white"
                : "text-stone-600 hover:bg-stone-100"
            }`}
          >
            🔍 Chercher
          </button>
          <button
            onClick={() => { setView("collection"); setBook(null); }}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              view === "collection"
                ? "bg-stone-900 text-white"
                : "text-stone-600 hover:bg-stone-100"
            }`}
          >
            📚 Ma collection ({collection.length})
          </button>
        </nav>

        {/* ============================================================
            SECTION 3 : LE TOAST (confirmation transitoire)
            ============================================================ */}
        {toast && (
          <div className="mb-4 rounded-lg border border-green-200 bg-green-50
                          text-green-800 px-4 py-3 text-sm">
            {toast}
          </div>
        )}

        {/* ============================================================
            SECTION 4 : LA FICHE DU LIVRE
            Commune aux deux espaces — s'affiche dès que `book` existe,
            qu'il vienne d'une recherche OU de la collection.
            ============================================================ */}
        {book && status !== "loading" && (
          <div className="mt-6 rounded-xl border border-stone-200 bg-white p-5
                         flex gap-5 shadow-sm relative">

            {/* SECTION 4A : croix de fermeture, toujours visible
                (relative/absolute : ancrée au conteneur) */}
            <button
              onClick={() => setBook(null)}
              aria-label="Fermer la fiche"
              className="absolute top-3 right-3 w-8 h-8 rounded-full
                         text-stone-400 hover:text-stone-900 hover:bg-stone-100
                         transition-colors text-lg leading-none"
            >
              ✕
            </button>

            {/* SECTION 4B : couverture (ou placeholder) */}
            {book.coverUrl ? (
              <img
                src={book.coverUrl}
                alt={`Couverture de ${book.title}`}
                className="w-24 h-36 object-cover rounded shadow-md"
              />
            ) : (
              <div className="w-24 h-36 rounded bg-stone-200 flex items-center justify-center text-3xl">
                📕
              </div>
            )}

            <div className="flex-1">

              {/* SECTION 4C : informations du livre */}
              <h2 className="text-xl font-semibold">{book.title}</h2>
              <p className="text-stone-600 mt-0.5">{book.author}</p>
              <p className="text-sm text-stone-500 mt-2">
                {book.publisher} · {book.year} · {book.pages}
              </p>
              <p className="text-xs text-stone-400 mt-1">ISBN {book.isbn}</p>
              <p className="text-xs text-stone-400 mt-1">
                Sujets : {book.subjects.length > 0 ? book.subjects.join(", ") : "—"}
              </p>
              <p className="text-xs text-stone-500 mt-1">
                Description : {book.description || "—"}
              </p>

              {/* SECTION 4D : badge "dans la collection" (+ retrait),
                  OU bouton d'ajout */}
              {isInCollection(book.isbn) ? (
                <div className="mt-3 flex items-center gap-3 flex-wrap">
                  <span className="text-sm text-green-700 bg-green-50 border
                                   border-green-200 rounded-lg px-3 py-1.5">
                    ✓ Dans ta collection
                  </span>
                  {view === "search" && (
                    <button
                      onClick={() => setView("collection")}
                      className="text-sm text-stone-500 underline
                                 hover:text-stone-800 transition-colors"
                    >
                      Voir dans ma collection
                    </button>
                  )}
                  <button
                    onClick={() => {
                      removeFromCollection(book.isbn);
                      setToast(`🗑 « ${book.title} » retiré de ta collection`);
                      setTimeout(() => setToast(null), 3000);
                    }}
                    className="text-xs text-red-600 border border-red-200
                               rounded-lg px-2 py-1 hover:bg-red-50
                               transition-colors"
                  >
                    Retirer de la collection
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => addToCollection(book)}
                  className="mt-3 text-sm rounded-lg border border-stone-300 px-3 py-1.5
                             hover:bg-stone-100 transition-colors"
                >
                  + Ajouter à ma collection
                </button>
              )}

              {/* SECTION 4E : mes notes personnelles
                  (uniquement si le livre est DANS la collection) */}
              {isInCollection(book.isbn) && (
                <div className="mt-4">
                  <label className="block text-xs font-medium text-stone-500 mb-1">
                    ✏️ Mes notes
                  </label>
                  <textarea
                    value={collection.find((x) => x.isbn === book.isbn)?.personalNote ?? ""}
                    onChange={(e) => updateNote(book.isbn, e.target.value)}
                    placeholder="Mes impressions, citations préférées, où je l'ai rangé…"
                    className="w-full rounded-lg border border-stone-300 px-3 py-2
                               text-sm focus:outline-none focus:ring-2
                               focus:ring-amber-400 bg-white min-h-24"
                  />
                </div>
              )}

            </div>
          </div>
        )}

        {/* ============================================================
            SECTION 5 : LES DEUX ESPACES
            Selon `view` : tout l'espace recherche, OU tout l'espace
            collection. La fiche (section 4) vit AU-DESSUS, à part.
            ============================================================ */}
        {view === "search" ? (
          <section>

            {/* SECTION 5A : onglets du mode de recherche (ISBN / titre) */}
            <div className="flex gap-2 mb-3">
              <button
                onClick={() => { setMode("isbn"); setResults([]); setSearched(false); }}
                className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${
                  mode === "isbn"
                    ? "bg-amber-600 text-white border-amber-600"
                    : "bg-white text-stone-600 border-stone-300 hover:bg-stone-100"
                }`}
              >
                Par ISBN / scan
              </button>
              <button
                onClick={() => { setMode("title"); setBook(null); setSearched(false); }}
                className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${
                  mode === "title"
                    ? "bg-amber-600 text-white border-amber-600"
                    : "bg-white text-stone-600 border-stone-300 hover:bg-stone-100"
                }`}
              >
                Par titre / auteur
              </button>
            </div>

            {/* SECTION 5B : le formulaire actif selon le mode */}
            {mode === "isbn" ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  searchBook(isbn);
                }}
                className="flex gap-2"
              >
                <input
                  value={isbn}
                  onChange={(e) => setIsbn(e.target.value)}
                  placeholder="Ex. 9782070413119"
                  className="flex-1 rounded-lg border border-stone-300 px-4 py-2.5
                             focus:outline-none focus:ring-2 focus:ring-amber-400
                             bg-white"
                />
                <button
                  type="submit"
                  disabled={status === "loading"}
                  className="rounded-lg bg-amber-600 px-5 py-2.5 font-medium
                             text-white hover:bg-amber-700 disabled:opacity-50
                             transition-colors"
                >
                  {status === "loading" ? "Recherche…" : "Chercher"}
                </button>
              </form>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  searchByTitle(query);
                }}
                className="flex gap-2"
              >
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Ex. madame bovary, ou flaubert"
                  className="flex-1 rounded-lg border border-stone-300 px-4 py-2.5
                             focus:outline-none focus:ring-2 focus:ring-amber-400
                             bg-white"
                />
                <button
                  type="submit"
                  disabled={status === "loading"}
                  className="rounded-lg bg-amber-600 px-5 py-2.5 font-medium
                             text-white hover:bg-amber-700 disabled:opacity-50
                             transition-colors"
                >
                  {status === "loading" ? "Recherche…" : "Chercher"}
                </button>
              </form>
            )}

            {/* SECTION 5C : le scanner (uniquement en mode ISBN) */}
            {mode === "isbn" && (
              <button
                onClick={() => setScannerOpen(!scannerOpen)}
                className="mt-3 text-sm rounded-lg border border-stone-300 px-3 py-1.5
                           hover:bg-stone-100 transition-colors"
              >
                {scannerOpen ? "✕ Fermer le scanner" : "📷 Scanner un code-barres"}
              </button>
            )}

            {mode === "isbn" && scannerOpen && (
              <BarcodeScanner
                onScan={(code) => {
                  setIsbn(code);
                  setScannerOpen(false);
                  searchBook(code);
                }}
              />
            )}

            {/* SECTION 5D : bloc d'erreur (commun aux deux modes) */}
            {status === "error" && (
              <div className="mt-6 rounded-lg border border-red-200 bg-red-50 text-red-700 px-4 py-3">
                {errorMsg}
              </div>
            )}

            {/* SECTION 5E : liste des résultats (mode titre, fiche fermée) */}
            {mode === "title" && results.length > 0 && !book && (
              <div className="mt-6">
                <h2 className="font-semibold mb-3">
                  {Math.min(visibleCount, results.length)} affiché
                  {Math.min(visibleCount, results.length) > 1 ? "s" : ""}
                  {totalResults > results.length && (
                    <span className="font-normal text-stone-500">
                      {" "}sur ~{totalResults}
                    </span>
                  )}
                </h2>
                <ul className="grid grid-cols-1 gap-2">
                  {results.slice(0, visibleCount).map((r) => (
                    <li
                      key={r.key}
                      className="rounded-lg border border-stone-200 bg-white px-4 py-3
                                 flex items-center gap-4"
                    >
                      {/* mini couverture : édition exacte en priorité
                          (clé ISBN), repli work, puis placeholder ambre */}
                      <ResultCover
                        isbn={r.isbn}
                        workCoverUrl={r.coverUrl}
                        title={r.title}
                      />

                      {/* titre + infos */}
                      <div className="flex-1 min-w-0">
                        <p className="font-medium truncate">{r.title}</p>
                        <p className="text-sm text-stone-500">
                          {r.author} · {r.year} · {r.publisher}
                        </p>
                      </div>

                      {/* badge "déjà en collection" */}
                      {r.isbn && isInCollection(r.isbn) && (
                        <span className="text-xs text-green-700 bg-green-50
                                         border border-green-200 rounded px-2 py-0.5
                                         whitespace-nowrap">
                          ✓ collection
                        </span>
                      )}

                      {/* bouton Voir */}
                      <button
                        onClick={() => {
                          if (r.isbn) {
                            savedScrollRef.current = window.scrollY;
                            searchBook(r.isbn);
                          }
                        }}
                        disabled={!r.isbn}
                        className="text-sm rounded-lg border border-stone-300 px-3 py-1.5
                                   hover:bg-stone-100 disabled:opacity-40
                                   transition-colors"
                        title={r.isbn ? "Ouvrir la fiche complète" : "ISBN indisponible"}
                      >
                        Voir
                      </button>
                    </li>
                  ))}
                </ul>

                {/* Bouton « Afficher plus » : visible s'il reste du
                    déjà-chargé (révélation) OU du catalogue à charger. */}
                {(visibleCount < results.length || results.length < totalResults) && (
                  <button
                    onClick={loadMoreResults}
                    disabled={loadingMore}
                    className="mt-3 w-full rounded-lg border border-stone-300 bg-white
                               py-2.5 font-medium text-stone-700
                               hover:bg-stone-100 transition-colors disabled:opacity-50"
                  >
                    {loadingMore ? "Chargement…" : "Afficher plus"}
                  </button>
                )}
              </div>
            )}

            {/* SECTION 5F : message "aucun résultat" (mode titre) */}
            {mode === "title" && searched && results.length === 0 && status === "idle" && (
              <p className="mt-6 text-stone-500 text-sm">
                Aucun livre trouvé pour « {query} ». Essaie moins de mots, ou
                l'orthographe anglaise du titre.
              </p>
            )}

          </section>
        ) : (
          <section>

            {/* ============================================================
                SECTION 6 : L'ESPACE COLLECTION
                ============================================================ */}
            <h2 className="font-semibold mb-3">
              Ma collection ({filteredCollection.length}
              {collectionFilter.trim() && ` sur ${collection.length}`})
            </h2>

            {/* SECTION 6A : champ de recherche dans la collection
                (avec croix ✕ pour le vider d'un clic) */}
            {collection.length > 0 && (
              <div className="relative mb-3">
                <input
                  value={collectionFilter}
                  onChange={(e) => setCollectionFilter(e.target.value)}
                  placeholder="Rechercher dans ma collection…"
                  className="w-full rounded-lg border border-stone-300 px-4 py-2
                             text-sm focus:outline-none focus:ring-2
                             focus:ring-amber-400 bg-white"
                />
                {collectionFilter && (
                  <button
                    onClick={() => setCollectionFilter("")}
                    aria-label="Effacer la recherche"
                    className="absolute right-2 top-1/2 -translate-y-1/2
                               w-6 h-6 rounded-full text-stone-400
                               hover:text-stone-900 hover:bg-stone-100
                               transition-colors text-sm leading-none"
                  >
                    ✕
                  </button>
                )}
              </div>
            )}

            {/* SECTION 6B : liste (filtrée) OU messages */}
            {collection.length === 0 ? (
              <p className="text-stone-500 text-sm">
                Ta collection est vide pour l'instant. Va dans « Chercher » pour
                ajouter des livres.
              </p>
            ) : filteredCollection.length === 0 ? (
              <p className="text-stone-500 text-sm">
                Aucun livre ne correspond à « {collectionFilter} ».
              </p>
            ) : (
              <ul className="grid grid-cols-1 gap-2">
                {filteredCollection.map((b) => (
                  <li
                    key={b.isbn}
                    className="rounded-lg border border-stone-200 bg-white px-4 py-2.5
                               flex justify-between items-center text-sm gap-3"
                  >
                    {/* le titre est cliquable → ouvre la fiche (section 4) */}
                    <button
                      onClick={() => {
                        savedScrollRef.current = window.scrollY;
                        setBook(b);
                      }}
                      className="font-medium text-left hover:text-amber-700
                                 transition-colors"
                    >
                      {b.title}
                    </button>
                    <div className="flex items-center gap-3">
                      <span className="text-stone-500">{b.author}</span>
                      <button
                        onClick={() => removeFromCollection(b.isbn)}
                        className="text-xs text-red-600 border border-red-200
                                   rounded-lg px-2 py-1 hover:bg-red-50
                                   transition-colors"
                      >
                        Retirer
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

          </section>
        )}

      </div>
    </div>
  );
}