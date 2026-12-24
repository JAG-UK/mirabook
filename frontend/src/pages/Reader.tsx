import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  Alternative,
  Block,
  BookMeta,
  PageData,
  alternatives,
  audioUrl,
  explain,
  getBook,
  getPage,
  mediaUrl,
} from '../api/client'
import BlockRow from '../components/BlockRow'
import ChapterDrawer from '../components/ChapterDrawer'
import InfoPopover from '../components/InfoPopover'
import ProfileMenu from '../components/ProfileMenu'
import SelectionMenu, { SelectionState } from '../components/SelectionMenu'
import Spinner from '../components/Spinner'
import Toggle from '../components/Toggle'
import { sentenceAround } from '../lib/context'
import { getProgress, saveProgress } from '../lib/progress'
import { useProfile } from '../lib/profiles'
import { OfflineBook, getOfflineBook } from '../lib/offline'
import { addWord } from '../lib/vocab'

interface PopoverState {
  x: number
  y: number
  title: string
  loading: boolean
  content?: ReactNode
}

export default function Reader() {
  const { bookId = '' } = useParams()
  const [params] = useSearchParams()
  const { active } = useProfile()
  const settings = active.settings
  const [meta, setMeta] = useState<BookMeta | null>(null)

  // Arriving with ?page= means something sent you here to look at one place —
  // a saved word, say. That is a peek, not a reading session: it must not
  // move a bookmark four hundred pages away.
  const asked = Number(params.get('page')) || null
  const [mode, setMode] = useState<'reading' | 'peek'>(asked ? 'peek' : 'reading')
  const peeking = mode === 'peek'
  const [page, setPage] = useState(() => asked ?? getProgress(active.id, bookId))
  const [dir, setDir] = useState<'next' | 'prev'>('next')
  const [data, setData] = useState<PageData | null>(null)
  // A page is loading whenever what is on screen is not the page we asked for.
  const loading = data?.number !== page
  const [error, setError] = useState<string | null>(null)

  const [blurEnabled, setBlurEnabled] = useState(true)
  const [audioOn, setAudioOn] = useState(false)
  const [audioIdx, setAudioIdx] = useState(0)
  const [playing, setPlaying] = useState(false) // mirrors the element; its events keep it honest
  const audioEl = useRef<HTMLAudioElement>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [sel, setSel] = useState<SelectionState | null>(null)
  const [popover, setPopover] = useState<PopoverState | null>(null)
  const [tocOpen, setTocOpen] = useState(false)
  const [turned, setTurned] = useState(false) // has any page turn happened yet?

  const cache = useRef<Map<number, PageData>>(new Map())
  const offlineRef = useRef<OfflineBook | undefined>(undefined)
  // State mirror of offlineRef for render-phase reads (the blob-URL memos);
  // callbacks keep using the ref so they never see a stale closure.
  const [offlineRec, setOfflineRec] = useState<OfflineBook | undefined>(undefined)
  const offlineModeRef = useRef(false)
  const [servingOffline, setServingOffline] = useState(false)

  const goOffline = useCallback(() => {
    offlineModeRef.current = true
    setServingOffline(true)
  }, [])

  // Load metadata. If the backend is unreachable, fall back to a downloaded copy.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const rec = await getOfflineBook(bookId)
      offlineRef.current = rec
      setOfflineRec(rec)
      try {
        const m = await getBook(bookId)
        if (cancelled) return
        setMeta(m)
        setPage((p) => Math.min(Math.max(1, p), m.page_count))
      } catch (e) {
        if (cancelled) return
        if (rec) {
          goOffline()
          setMeta(rec.meta)
          setPage((p) => Math.min(Math.max(1, p), rec.meta.page_count))
        } else {
          setError(String(e))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [bookId, goOffline])

  // Remember the page (bookmark) for this profile whenever it changes —
  // unless this is a peek, where paging around to check context should leave
  // the reader's real place alone.
  useEffect(() => {
    if (meta && !peeking) saveProgress(active.id, bookId, page)
  }, [active.id, bookId, page, meta, peeking])

  const localPage = (n: number): PageData =>
    offlineRef.current?.pages.find((p) => p.number === n) ?? {
      number: n,
      blocks: [],
      translations: [],
    }

  const ensurePage = useCallback(
    async (n: number): Promise<PageData> => {
      const hit = cache.current.get(n)
      if (hit) return hit
      if (offlineModeRef.current) {
        const pd = localPage(n)
        cache.current.set(n, pd)
        return pd
      }
      try {
        const d = await getPage(bookId, n)
        cache.current.set(n, d)
        return d
      } catch (e) {
        // Backend went away mid-session — serve from a downloaded copy if we have one.
        if (offlineRef.current) {
          goOffline()
          const pd = localPage(n)
          cache.current.set(n, pd)
          return pd
        }
        throw e
      }
    },
    [bookId, goOffline],
  )

  // When offline, resolve image src paths to cached blob URLs.
  const blobUrls = useMemo(() => {
    const m: Record<string, string> = {}
    if (servingOffline && offlineRec) {
      for (const [src, blob] of Object.entries(offlineRec.images)) {
        m[src] = URL.createObjectURL(blob)
      }
    }
    return m
  }, [servingOffline, offlineRec])
  useEffect(() => () => Object.values(blobUrls).forEach((u) => URL.revokeObjectURL(u)), [blobUrls])
  const imageSrc = useCallback((src: string) => blobUrls[src] ?? mediaUrl(src), [blobUrls])

  // Load the current page, then prefetch the next one.
  useEffect(() => {
    if (!meta) return
    let cancelled = false
    // Async IIFE so the page data lands after this effect body has returned.
    void (async () => {
      try {
        const d = await ensurePage(page)
        if (cancelled) return
        setData(d)
        // Peeking is a glance, so there is no next page to warm — and warming
        // one costs the model a translation nobody asked for.
        if (!peeking && page < meta.page_count) ensurePage(page + 1).catch(() => {})
      } catch (e) {
        if (cancelled) return
        setError(String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [meta, page, ensurePage, peeking])

  const go = useCallback(
    (n: number) => {
      if (!meta) return
      const target = Math.min(Math.max(1, n), meta.page_count)
      setPage((p) => {
        if (target !== p) {
          setDir(target > p ? 'next' : 'prev')
          setAudioIdx(0)
          setTurned(true)
          setSel(null)
        }
        return target
      })
    },
    [meta],
  )

  // --- audiobook mode: read the page aloud, block by block, and turn the
  // page by itself when the last one ends. Stops at the end of the book.
  const readable = useMemo(
    () => (data?.blocks ?? []).filter((b) => b.type !== 'image' && b.text.trim()),
    [data],
  )

  // Offline: resolve block audio from the downloaded blobs, like images.
  const audioUrls = useMemo(() => {
    const m: Record<string, string> = {}
    if (servingOffline && offlineRec) {
      for (const [id, blob] of Object.entries(offlineRec.audio ?? {})) {
        m[id] = URL.createObjectURL(blob)
      }
    }
    return m
  }, [servingOffline, offlineRec])
  useEffect(
    () => () => Object.values(audioUrls).forEach((u) => URL.revokeObjectURL(u)),
    [audioUrls],
  )

  const blockAudio = useCallback(
    (b: Block) => audioUrls[b.id] ?? audioUrl(bookId, b.id),
    [audioUrls, bookId],
  )

  const togglePlay = useCallback(() => {
    const el = audioEl.current
    if (!el) return
    if (el.paused) el.play().catch(() => {})
    else el.pause()
  }, [])

  useEffect(() => {
    const el = audioEl.current
    // Wait until the page on screen is the page we are on — mid-turn, `data`
    // is still the old page and would read the wrong paragraph.
    if (!audioOn || !el || data?.number !== page) return
    const b = readable[audioIdx]
    if (!b) {
      // Nothing readable on this page: turn once the effect body has settled.
      const t = setTimeout(() => {
        if (meta && page < meta.page_count) go(page + 1)
        else setAudioOn(false)
      }, 0)
      return () => clearTimeout(t)
    }
    el.src = blockAudio(b)
    el.play().catch(() => {})
    // Preload kick: have the server synthesize the next paragraph while this
    // one plays — it hides the few seconds of CPU latency on first play.
    const next = readable[audioIdx + 1]
    if (next && !audioUrls[next.id]) fetch(blockAudio(next)).catch(() => {})
  }, [audioOn, data, page, readable, audioIdx, meta, go, blockAudio, audioUrls])

  // Keyboard paging.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') go(page + 1)
      else if (e.key === 'ArrowLeft') go(page - 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [go, page])

  const transMap = useMemo(() => {
    const m = new Map<string, PageData['translations'][number]>()
    data?.translations.forEach((t) => m.set(t.id, t))
    return m
  }, [data])

  // The chapter whose start is at or before the current page.
  const currentChapter = useMemo(() => {
    if (!meta?.toc?.length) return null
    let cur: string | null = null
    for (const t of meta.toc) {
      if (t.page <= page) cur = t.title
      else break
    }
    return cur
  }, [meta, page])

  // Blocks worth rendering; a page with none is genuinely blank.
  const renderable = useMemo(
    () => data?.blocks.filter((b) => b.type === 'image' || b.text.trim()) ?? [],
    [data],
  )

  function handleSourceMouseUp(block: Block) {
    if (offlineModeRef.current) return // explanations need the backend
    const s = window.getSelection()
    const text = s?.toString().trim() ?? ''
    if (!text || s!.rangeCount === 0) {
      setSel(null)
      return
    }
    const rect = s!.getRangeAt(0).getBoundingClientRect()
    // The block can be a whole title page; the model wants the sentence.
    const context = sentenceAround(block.text, text)
    setSel({ x: rect.left + rect.width / 2, y: rect.top, text, context })
  }

  async function runExplain(kind: 'grammar' | 'idiom') {
    if (!sel) return
    const { x, y, text, context } = sel
    setSel(null)
    setPopover({ x, y, title: kind === 'idiom' ? 'Idiom' : 'Grammar', loading: true })
    try {
      const ex = await explain(text, context, kind)
      const onSave = () =>
        addWord(active.id, {
          text,
          context,
          kind,
          explanation: ex.text,
          gloss: ex.gloss, // the answer side of the review card
          bookId,
          bookTitle: meta?.title ?? '',
          page, // so a review card can offer to show it in place
        })
      setPopover(
        (p) => p && { ...p, loading: false, content: <ExplainBody text={ex.text} onSave={onSave} /> },
      )
    } catch {
      setPopover((p) => p && { ...p, loading: false, content: 'Could not load explanation.' })
    }
  }

  async function handleAlternatives(block: Block, anchor: { x: number; y: number }) {
    setPopover({ ...anchor, title: 'Other translations', loading: true })
    try {
      const alts = await alternatives(block.text, block.text)
      setPopover(
        (p) => p && { ...p, loading: false, content: <AlternativesList items={alts} /> },
      )
    } catch {
      setPopover((p) => p && { ...p, loading: false, content: 'Could not load options.' })
    }
  }

  if (error) {
    return (
      <div className="mx-auto max-w-xl px-5 py-16 text-center">
        <p className="text-red-700">{error}</p>
        <Link to="/" className="mt-4 inline-block text-stone-600 underline">
          Back to library
        </Link>
      </div>
    )
  }

  // Slide/fade animate the whole content; flip uses a separate page-turn leaf
  // plus a delayed reveal so the new text only appears once the leaf passes
  // the centre of the book.
  const wrapperAnim =
    settings.animation === 'slide'
      ? `pt-slide-${dir}`
      : settings.animation === 'fade'
        ? 'pt-fade'
        : settings.animation === 'flip'
          ? 'pt-reveal'
          : ''

  return (
    <div className="reader-root min-h-full" data-theme={settings.theme} data-font={settings.font}>
      {/* Toolbar */}
      <header
        className="sticky top-0 z-20 border-b backdrop-blur"
        style={{ backgroundColor: 'var(--bar)', borderColor: 'var(--bar-border)' }}
      >
        <div className="mx-auto flex max-w-5xl items-center gap-2 px-4 py-2.5 sm:gap-3">
          <Link to="/" className="text-[color:var(--muted)] hover:opacity-80" title="Library">
            ←
          </Link>
          <span
            className="shrink-0 truncate text-lg font-semibold"
            style={{ fontFamily: 'var(--book-font)' }}
          >
            {meta?.title ?? '…'}
          </span>
          {meta && meta.toc.length > 0 && (
            <button
              onClick={() => setTocOpen(true)}
              className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-sm text-[color:var(--muted)] hover:bg-black/5"
              title="Chapters"
            >
              <span className="text-base leading-none">☰</span>
              <span className="hidden sm:inline">Chapters</span>
            </button>
          )}
          {servingOffline && (
            <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">
              Offline
            </span>
          )}
          {currentChapter && (
            <span
              className="hidden min-w-0 truncate text-sm text-[color:var(--muted)] lg:inline"
              title={currentChapter}
            >
              — {currentChapter}
            </span>
          )}

          <div className="ml-auto flex items-center gap-2">
            <Toggle
              label="Peek"
              tone="amber"
              checked={peeking}
              onChange={(next) => {
                // Turning it off means "I am reading here now", so the
                // bookmark moves to this page rather than staying behind.
                if (!next) saveProgress(active.id, bookId, page)
                setSel(null) // the reloaded page invalidates any selection
                setMode(next ? 'peek' : 'reading')
              }}
              title="Look around without moving your place in the book"
            />
            <Toggle
              label="Blur"
              checked={blurEnabled}
              onChange={setBlurEnabled}
              title="Hide the translation until you hover or tap it"
            />
            <Toggle
              label="Listen"
              checked={audioOn}
              onChange={(next) => {
                if (!next) audioEl.current?.pause()
                setAudioOn(next)
              }}
              title="Read the page aloud and turn pages automatically"
            />
            <div className="flex items-center gap-1 text-sm text-[color:var(--ink-soft)]">
              <button
                onClick={() => go(page - 1)}
                disabled={page <= 1}
                className="rounded px-2 py-1 hover:bg-black/5 disabled:opacity-30"
              >
                ‹
              </button>
              <span className="tabular-nums">
                {page} / {meta?.page_count ?? '…'}
              </span>
              <button
                onClick={() => go(page + 1)}
                disabled={!!meta && page >= meta.page_count}
                className="rounded px-2 py-1 hover:bg-black/5 disabled:opacity-30"
              >
                ›
              </button>
            </div>
            <ProfileMenu />
          </div>
        </div>
      </header>

      {/* Page body — styled as an open book resting on a desk */}
      <main className="reader-desk min-h-full px-3 py-6 md:px-6 md:py-10">
        <div className="book-surface mx-auto flex min-h-[60vh] max-w-5xl flex-col px-6 py-8 md:px-12 md:py-12">
          {/* running heads */}
          <div
            className="mb-5 hidden grid-cols-2 gap-x-16 border-b pb-2 text-[11px] font-semibold uppercase tracking-widest text-[color:var(--muted)] md:grid"
            style={{ borderColor: 'var(--bar-border)' }}
          >
            <div>{meta?.source_lang ?? 'Original'}</div>
            <div>{meta?.target_lang ?? 'Translation'}</div>
          </div>

          {/* a single page-leaf that sweeps from the spine (flip animation);
              keyed by page so each turn remounts and replays it */}
          {settings.animation === 'flip' && turned && (
            <div key={page} className={`page-leaf ${dir === 'next' ? 'leaf-next' : 'leaf-prev'}`} aria-hidden />
          )}

          {/* keyed by page so each turn replays slide/fade */}
          <div key={page} className={`flex flex-1 flex-col ${wrapperAnim}`}>
            {loading ? (
              <div className="py-20">
                <Spinner label="Translating this page…" />
                <p className="mt-2 text-sm text-[color:var(--muted)]">
                  First visit to a page runs the model; it’s cached after that.
                </p>
              </div>
            ) : renderable.length === 0 ? (
              <div className="flex flex-1 items-center justify-center py-20 text-[color:var(--muted)]">
                <span className="italic">(blank page)</span>
              </div>
            ) : (
              <div
                className="grid grid-cols-1 gap-x-8 gap-y-1 md:grid-cols-2 md:gap-x-16"
                style={{ fontSize: `${settings.fontScale}rem`, lineHeight: settings.lineSpacing }}
              >
                {renderable.map((b) => (
                  <BlockRow
                    key={b.id}
                    block={b}
                    translation={transMap.get(b.id)}
                    blurEnabled={blurEnabled}
                    hovered={hoveredId === b.id}
                    onHover={setHoveredId}
                    onSourceMouseUp={handleSourceMouseUp}
                    onAlternatives={handleAlternatives}
                    imageSrc={imageSrc}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </main>

      {/* Subtle page-turn buttons flanking the book (desktop) */}
      <button
        onClick={() => go(page - 1)}
        disabled={page <= 1}
        aria-label="Previous page"
        className="fixed left-2 top-1/2 z-20 hidden h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full border border-stone-300/70 bg-white/70 text-2xl text-stone-500 shadow-sm backdrop-blur transition hover:bg-white hover:text-stone-800 disabled:pointer-events-none disabled:opacity-0 md:flex lg:left-6"
      >
        ‹
      </button>
      <button
        onClick={() => go(page + 1)}
        disabled={!!meta && page >= meta.page_count}
        aria-label="Next page"
        className="fixed right-2 top-1/2 z-20 hidden h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full border border-stone-300/70 bg-white/70 text-2xl text-stone-500 shadow-sm backdrop-blur transition hover:bg-white hover:text-stone-800 disabled:pointer-events-none disabled:opacity-0 md:flex lg:right-6"
      >
        ›
      </button>

      {/* Audiobook transport — floating pill, only while Listen is on. */}
      {audioOn && (
        <div
          role="group"
          aria-label="Audiobook controls"
          className="fixed bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-stone-300/70 bg-white/85 px-1.5 py-1 shadow-md backdrop-blur"
        >
          <button
            onClick={() => setAudioIdx((i) => Math.max(0, i - 1))}
            disabled={audioIdx === 0}
            aria-label="Previous paragraph"
            title="Previous paragraph"
            className="rounded-full px-2 py-1 text-stone-500 transition hover:bg-black/5 hover:text-stone-800 disabled:pointer-events-none disabled:opacity-30"
          >
            ⏮
          </button>
          <button
            onClick={togglePlay}
            aria-label={playing ? 'Pause' : 'Play'}
            title={playing ? 'Pause' : 'Play'}
            className="rounded-full px-2.5 py-1 text-xl leading-none text-stone-600 transition hover:bg-black/5 hover:text-stone-900"
          >
            {playing ? '⏸' : '▶'}
          </button>
          <button
            onClick={() => setAudioIdx((i) => i + 1)}
            aria-label="Next paragraph"
            title="Next paragraph"
            className="rounded-full px-2 py-1 text-stone-500 transition hover:bg-black/5 hover:text-stone-800"
          >
            ⏭
          </button>
          {readable.length > 0 && (
            <span className="px-1.5 text-xs tabular-nums text-stone-500">
              {Math.min(audioIdx + 1, readable.length)} / {readable.length}
            </span>
          )}
        </div>
      )}

      {/* The audiobook's voice — offscreen. */}
      <audio
        ref={audioEl}
        onEnded={() => setAudioIdx((i) => i + 1)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        className="hidden"
      />

      <ChapterDrawer
        open={tocOpen}
        toc={meta?.toc ?? []}
        currentPage={page}
        onSelect={(p) => go(p)}
        onClose={() => setTocOpen(false)}
      />

      {sel && (
        <SelectionMenu
          sel={sel}
          onGrammar={() => runExplain('grammar')}
          onIdiom={() => runExplain('idiom')}
        />
      )}

      {popover && (
        <InfoPopover
          x={popover.x}
          y={popover.y}
          title={popover.title}
          onClose={() => setPopover(null)}
        >
          {popover.loading ? <Spinner label="Thinking…" /> : popover.content}
        </InfoPopover>
      )}
    </div>
  )
}

function ExplainBody({ text, onSave }: { text: string; onSave: () => void }) {
  const [saved, setSaved] = useState(false)
  return (
    <div>
      <div className="md">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
      </div>
      <button
        onClick={() => {
          onSave()
          setSaved(true)
        }}
        disabled={saved}
        className="mt-3 rounded-md border border-stone-300 px-2.5 py-1 text-xs font-medium text-stone-600 hover:bg-stone-100 disabled:opacity-60"
      >
        {saved ? 'Saved ✓' : '+ Save to words'}
      </button>
    </div>
  )
}

function AlternativesList({ items }: { items: Alternative[] }) {
  if (items.length === 0) return <span className="text-stone-500">No alternatives.</span>
  return (
    <ul className="space-y-2">
      {items.map((a, i) => (
        <li key={i} className="border-l-2 border-stone-200 pl-3">
          <div>{a.text}</div>
          {a.note && <div className="mt-0.5 text-xs text-stone-500">{a.note}</div>}
        </li>
      ))}
    </ul>
  )
}
