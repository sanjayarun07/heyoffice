import { ChevronLeft, ChevronRight } from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'

interface Suggestion {
  title: string
  text: string
}

interface Category {
  id: string
  label: string
  /** tool servers that must be on for these prompts to work */
  needs: string[]
  sub: string
  items: Suggestion[]
}

const CATEGORIES: Category[] = [
  {
    id: 'workflows',
    label: 'Workflows',
    needs: ['genoffice', 'images', 'media'],
    sub: 'Bigger jobs that take several steps: it plans, makes each piece, has the result reviewed, and tells you what to check.',
    items: [
      {
        title: 'Creator-style product ad',
        text: 'Make a 20-second vertical UGC ad for a vitamin C serum called Luma: 15% vitamin C, lightweight, $24 at lumaskin.example. I will attach the product photo. Show me the brief first.',
      },
      {
        title: 'Researched report',
        text: 'Research the electric two-wheeler market in India (size, top five makers, growth, risks) and write a six-page Word report with a chart and a source list.',
      },
      {
        title: 'Product launch kit',
        text: 'For a reusable water bottle brand called Tide, make a launch kit: a one-page brief (Word), a six-slide pitch deck, three social images, and a 15-second teaser video. Show me the plan first.',
      },
      {
        title: 'Investor pitch deck',
        text: 'Build a ten-slide investor deck for a meal-kit startup: problem, solution, market, traction, business model, team, ask. Research the market size and cite it. Use placeholders for our own numbers.',
      },
      {
        title: 'Explainer video with a script',
        text: 'Make a 45-second explainer video on how two-factor authentication protects an account: script, storyboard, clips, narration and captions. Show me the script and shot list first.',
      },
      {
        title: 'Storyboard for a short film',
        text: 'Create an eight-panel storyboard for a 60-second film about a lighthouse keeper who finds a message in a bottle. Keep one look and the same character in every panel.',
      },
      {
        title: 'Budget with a summary deck',
        text: 'Create a 12-month budget spreadsheet for a five-person startup with live totals, then a four-slide deck that summarises it for the board.',
      },
    ],
  },
  {
    id: 'ads',
    label: 'Ad templates',
    needs: ['images', 'media'],
    sub: 'Proven ad shapes. Swap in your product and facts; it shows the brief and the price before making anything.',
    items: [
      {
        title: 'Problem, then product',
        text: 'Make a 15-second vertical ad for [product] in the problem-solution shape: 3 seconds on the problem ([the problem]), the product arriving as the answer, one proof point ([a fact I can stand behind]), and a closing line with [price or offer]. I will attach the product photo. Show me the brief first.',
      },
      {
        title: 'Spokesperson from a photo',
        text: 'I will attach a portrait. Make a 20-second vertical spokesperson ad where that person says, in a premium voice that suits them: "[the script, about 50 words]". Use the talking photo, add captions, and end on a card with [brand and offer]. Show me the brief first.',
      },
      {
        title: 'Three reasons',
        text: 'Make a 20-second vertical ad for [product] as "three reasons": a hook line, then three short shots each showing one reason ([reason 1], [reason 2], [reason 3]) with a big caption, then the product and [price]. Voiceover throughout, light music under it. I will attach the product photo. Show me the brief first.',
      },
      {
        title: 'Before and after',
        text: 'Make a 12-second vertical before-and-after ad for [product]: the "before" scene ([what it looks like without it]), a quick transition, the "after" scene with the product, and a closing line. Only show results I have told you are real. I will attach the product photo. Show me the brief first.',
      },
      {
        title: 'Unboxing',
        text: 'Make a 15-second vertical unboxing ad for [product]: hands opening the box on a clean table, the product lifted out, two close-ups of details ([detail 1], [detail 2]), and an end card with [brand and price]. Soft music, no voice. I will attach the product photo. Show me the brief first.',
      },
      {
        title: 'Offer countdown',
        text: 'Make a 10-second square ad for [brand]\'s sale: bold text "[offer, e.g. 30% off]", three fast product shots, "[end date]" and "[where to buy]" on the last frame, with upbeat music. I will attach product photos. Show me the brief first.',
      },
    ],
  },
  {
    id: 'video',
    label: 'Video',
    needs: ['media'],
    sub: 'Describe a video and it plans the shots, makes the clips and voiceover, and joins them. Each clip takes a minute or two.',
    items: [
      {
        title: 'Short product ad',
        text: 'Make a 20-second ad for a coffee subscription called Blue Door: four shots with a voiceover. Show me the plan first.',
      },
      {
        title: 'Animate an image',
        text: 'Create an image of a paper boat on a pond, then turn it into a 5-second clip with gentle ripples.',
      },
      {
        title: 'Talking presenter',
        text: 'Make an 8-second vertical clip of a friendly presenter in a bright kitchen saying: "Three things I wish I knew before buying an air fryer."',
      },
      {
        title: 'Cinematic establishing shot',
        text: 'Make a 6-second wide shot: slow aerial push-in over a misty pine valley at sunrise, with a river catching the light. Landscape.',
      },
      {
        title: 'Add captions to a video',
        text: 'I will attach a video. Add large captions that follow the speech, placed in the lower third.',
      },
      {
        title: 'Record a voiceover',
        text: 'Record this as a voiceover in a British voice: "Welcome to the team. Here is what your first week looks like."',
      },
    ],
  },
  {
    id: 'images',
    label: 'Images',
    needs: ['images'],
    sub: 'Describe an image to create it, then ask for changes. Each version stays in the chat.',
    items: [
      {
        title: 'Design a logo',
        text: 'Create a simple flat logo for a coffee subscription called Blue Door: a blue door with a coffee cup, on white.',
      },
      {
        title: 'Product photo',
        text: 'Create a studio product photo of a matte black water bottle on a wet slate surface, soft side light, shallow depth of field.',
      },
      {
        title: 'Edit a photo',
        text: 'I will attach a photo. Remove the background and put the subject on a plain light grey backdrop.',
      },
      {
        title: 'Poster with text',
        text: 'Create a portrait poster for a Friday team lunch with the words "Team Lunch, Friday 1 pm" in bold type.',
      },
      {
        title: 'Social post set',
        text: 'Create three square social images for a bakery opening on 5 March: one with the date, one of the bread counter, one of the shop front. Same colours and style in all three.',
      },
      {
        title: 'Illustration',
        text: 'Create a landscape illustration of a small team working around a table, warm colours, flat style.',
      },
    ],
  },
  {
    id: 'documents',
    label: 'Documents',
    needs: ['genoffice'],
    sub: 'Ask for a document, spreadsheet or presentation and get a real file back, or attach one to edit.',
    items: [
      {
        title: 'Write a document',
        text: 'Write a one-page project brief for a mobile app redesign as a Word document, with goals, scope, timeline and risks.',
      },
      {
        title: 'Build a spreadsheet',
        text: 'Create a 12-month budget spreadsheet for a five-person startup with categories, monthly columns and live total formulas.',
      },
      {
        title: 'Make a short deck',
        text: 'Make a five-slide presentation introducing our company to a new enterprise customer: who we are, what we do, proof, pricing, next steps.',
      },
      {
        title: 'Create a PDF',
        text: 'Write a one-page onboarding checklist for a new engineer joining a small team, and give it to me as a PDF.',
      },
      {
        title: 'Edit a file',
        text: 'I will attach a Word document. Tighten the wording, fix the heading levels, and add a short summary at the top.',
      },
      {
        title: 'Convert a file',
        text: 'I will attach a PDF. Convert it to an editable Word document and keep the tables.',
      },
    ],
  },
  {
    id: 'research',
    label: 'Research',
    needs: ['web'],
    sub: 'Ask a question and it searches the web and reads the pages to answer, with sources.',
    items: [
      {
        title: 'Research a topic',
        text: 'What changed in the latest Model Context Protocol specification? Summarise it with sources.',
      },
      {
        title: 'Compare products',
        text: 'Compare the three most popular open-source vector databases today: strengths, limits and licences, with sources.',
      },
      {
        title: 'Check a fact',
        text: 'What is the current stable version of Node.js and when does its support end? Cite the source.',
      },
      {
        title: 'Summarise a page',
        text: 'Read https://modelcontextprotocol.io and give me a five-point summary.',
      },
    ],
  },
  {
    id: 'ask',
    label: 'Ask',
    needs: [],
    sub: 'Ask anything: explain, draft, compare or plan.',
    items: [
      { title: 'Explain something', text: 'Explain how OAuth 2.0 authorization code flow works, step by step.' },
      { title: 'Draft a message', text: 'Draft a polite email asking a vendor for a two-week extension on a delivery.' },
      { title: 'Compare options', text: 'Compare PostgreSQL and SQLite for a small internal tool, and recommend one.' },
      { title: 'Plan something', text: 'Outline a four-week launch plan for a new mobile app feature.' },
    ],
  },
]

/** the categories whose tools are all on, in the order they are shown */
export function categoriesFor(tools: string[]): Category[] {
  return CATEGORIES.filter((c) => c.needs.every((n) => tools.includes(n)))
}

export const EmptyState = memo(function EmptyState({
  ready,
  tools,
  onPick,
}: {
  /** false until the app knows which tools exist: suggestions shown before that would be the wrong ones */
  ready: boolean
  tools: string[]
  onPick: (text: string) => void
}) {
  const available = useMemo(() => categoriesFor(tools), [tools])
  const [chosen, setChosen] = useState<string | null>(null)
  // a tool switched off takes its category away: fall back to the first one left
  const current = available.find((c) => c.id === chosen) ?? available[0]!
  const track = useRef<HTMLUListElement>(null)
  const [ends, setEnds] = useState({ start: true, end: false })

  const measure = useCallback(() => {
    const el = track.current
    if (!el) return
    const start = el.scrollLeft <= 1
    const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1
    setEnds((prev) => (prev.start === start && prev.end === end ? prev : { start, end }))
  }, [])

  // a new category starts from its first card
  useEffect(() => {
    const el = track.current
    if (!el) return
    el.scrollLeft = 0
    measure()
  }, [current.id, ready, measure])

  useEffect(() => {
    const el = track.current
    if (!el) return
    let frame = 0
    const onScroll = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          measure()
        })
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    const watch = new ResizeObserver(onScroll)
    watch.observe(el)
    return () => {
      el.removeEventListener('scroll', onScroll)
      watch.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
    // the row is not in the page until the settings have loaded
  }, [ready, measure])

  const page = (direction: 1 | -1) => {
    const el = track.current
    if (!el) return
    // most of a screenful, so the last card seen stays in view as the first
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollBy({ left: direction * el.clientWidth * 0.85, behavior: calm ? 'auto' : 'smooth' })
  }

  // nothing until the app knows which tools exist: suggestions shown before that would be the wrong ones
  if (!ready) return null

  return (
    <div className="home-suggest">
        <div className="suggest-bar">
          {available.length > 1 && (
            <div className="suggest-tabs" role="group" aria-label="Kind of suggestion">
              {available.map((c) => (
                <button
                  key={c.id}
                  className={`toggle${c.id === current.id ? ' on' : ''}`}
                  aria-pressed={c.id === current.id}
                  onClick={() => setChosen(c.id)}
                >
                  {c.label}
                </button>
              ))}
            </div>
          )}
          <div className="suggest-arrows">
            <button className="icon-btn" aria-label="Previous suggestions" disabled={ends.start} onClick={() => page(-1)}>
              <ChevronLeft size={20} />
            </button>
            <button className="icon-btn" aria-label="More suggestions" disabled={ends.end} onClick={() => page(1)}>
              <ChevronRight size={20} />
            </button>
          </div>
        </div>

        <ul className="suggestions" ref={track} aria-label={`${current.label} suggestions`}>
          {current.items.map((s) => (
            <li key={s.title}>
              <button className="suggestion" onClick={() => onPick(s.text)}>
                <span className="suggestion-title">{s.title}</span>
                <span className="suggestion-text">{s.text}</span>
              </button>
            </li>
          ))}
        </ul>
        <p className="suggest-sub">{current.sub}</p>
    </div>
  )
})

/** The greeting above the message box on a new chat. */
export const Hero = memo(function Hero() {
  return (
    <div className="hero">
      <h2 className="hero-title">
        What should we <em>make?</em>
      </h2>
      <p className="hero-sub">Documents, decks, sheets, images and video, made in one chat.</p>
    </div>
  )
})
