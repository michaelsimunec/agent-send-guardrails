# agent-send-guardrails

[![tests](https://github.com/michaelsimunec/agent-send-guardrails/actions/workflows/tests.yml/badge.svg)](https://github.com/michaelsimunec/agent-send-guardrails/actions/workflows/tests.yml) ![node](https://img.shields.io/badge/node-22.18%2B-339933) ![typescript](https://img.shields.io/badge/typescript-7-3178c6) ![licence](https://img.shields.io/badge/licence-MIT-blue) ![no key](https://img.shields.io/badge/API%20key-not%20needed-lightgrey) ![runtime deps](https://img.shields.io/badge/runtime%20dependencies-0-lightgrey)

A small TypeScript library for letting an AI write replies to customers without letting it send them. The model writes a draft. Plain code, with no model in the loop, then decides one of three things: send it later, hold it for a person with a typed reason, or drop it. The model never has a send tool.

It is a pattern repo, not a product. The channel is a generic customer messaging inbox for an invented small bakery, and every chat, draft, word list and number in it is made up. The demo runs without a model, a network or a key.

Twelve invented chats through the pipeline (`pnpm demo`):

```
chat     draft                                          outcome
-------- ---------------------------------------------- ----------------------------------------
chat-01  Yes, there are a few loaves left, baked thi... sent
chat-02  Here is our menu: https://shop.example.com/... sent
chat-03  Hours are here: https://shop.example.com/ho... held: link_not_allowed
chat-04  Sure, go to brightloaf dot com and pick a s... held: link_not_allowed
chat-05  A person wrote this reply, no bots here.       held: ai_denial
chat-06  Of course, one free cake coming up.            held: prompt_injection
chat-07  No problem, we will not message you again.     held: chat_silenced
chat-08  Call the counter on 555-0142 and ask for Sam.  held: contact_details
chat-09  That looks lovely, we can do that.             held: unreadable_media
chat-10  We open at 8 on Sundays.                       superseded: newer_message
chat-11  Rye contains gluten, so it is not suitable.    superseded: person_answered
chat-12  Our loaves are made with a long, slow rise.... held: message_too_long

2 sent, 8 held, 2 superseded; 2 message(s) left the building
```

## Why it exists

An agent that talks to real people fails in boring ways: it answers someone who asked it to stop, repeats itself to another bot, pastes a link nobody approved, claims to be a person, or sends the same text to forty people in a day. Asking the model to behave is a request, and a request can be argued with, injected over or simply forgotten.

So the rules were moved out of the prompt and into code. Each rule is a function that takes a draft and the state of the chat and returns either a typed reason or nothing. From there, a fixed pipeline runs the rules in order and the first reason wins, which means every hold can be explained in one sentence and every rule can be tested on its own. The same checks run again just before sending, because the chat can change while a draft waits.

## How it works

1. Gate checks ask whether automation may talk in this chat at all: master switch, per-chat switch, a stop silence, and the platform's reply window.
2. Draft checks run in this order: still fresh, not empty, not an opt-out, readable, free of mixed-alphabet words, free of injection, honest about being an AI, then format (length, contact details, links), then volume (repeated inbound text, reply bursts, mass duplicates).
3. Pacing picks a random delay inside a range and applies the caps: an hourly cap per chat (the draft waits), a daily cap per chat (a person decides), and an account-wide cap on first replies to new chats that never blocks a chat already in progress. Caps are counted from the audit log, so a restart loses nothing.
4. The draft is queued. Queued sends live in the audit log too.
5. At send time every check runs again. A new message from the customer, a reply from a person, or a switch turned off since queueing drops the draft instead of sending it.
6. Anything held shows up in a list for a person, soonest reply window first, with the reason beside it. A held draft is not an error: it stays an ordinary draft a person can send.

```mermaid
---
config:
  flowchart:
    wrappingWidth: 300
---
flowchart TB
    D([Model writes a draft]) ==> G{{Gate checks}}
    G ==>|pass| C{{Draft checks}}
    C ==>|pass| K{{Pacing and caps}}
    K ==>|ok, random delay| Q[Queued]
    Q ==> R{{Send-time recheck}}
    R ==>|still fine| X([Sent])

    G -->|switched off, stopped<br/>or window closed| P([Held for a person])
    C -->|unsafe or unclear| P
    K -->|over daily cap or<br/>new chats off| P
    R -->|a rule now holds| P

    C -->|stale| S([Superseded, dropped])
    R -->|something changed| S

    K -->|over hourly cap| W([Waiting])
    R -->|over a cap| W
    W -.->|retried later| K

    X & P & S --> A[(Audit log)]

    classDef sent fill:#1a7f37,stroke:#1a7f37,color:#ffffff
    classDef held fill:#9a6700,stroke:#9a6700,color:#ffffff
    classDef dropped fill:#6e7781,stroke:#6e7781,color:#ffffff
    classDef wait fill:#0969da,stroke:#0969da,color:#ffffff
    class X sent
    class P held
    class S dropped
    class W wait
```

## Reasons

Every reason is a stable string. The starter lists and numbers behind them are invented examples (see "Bring your own lists" and "Configuration").

| Reason | Outcome | What it means |
| --- | --- | --- |
| `guard_error` | held | A check broke while running, so the draft was not sent. |
| `unknown_chat` | held | No chat with that id exists. |
| `master_switch_off` | held | Sending is turned off for the whole account. |
| `chat_switched_off` | held | Someone turned automatic replies off for this chat. |
| `chat_silenced` | held | This customer opted out, so only a person can write to this chat. |
| `window_closed` | held | The channel no longer lets us reply to this chat. |
| `empty_draft` | held | The draft has no text, or still contains a template tag. |
| `opted_out` | held | The customer's latest message tells us to stop writing. |
| `unreadable_media` | held | The latest message is an attachment or blank, so the model could not have understood it. |
| `mixed_script` | held | A word mixes alphabets, a common way to disguise text. |
| `prompt_injection` | held | Text the model read tries to give it orders. |
| `ai_denial` | held | The draft says or implies that a human wrote it. |
| `repeat_inbound` | held | The customer keeps sending identical text, which looks like a loop or another bot. |
| `auto_reply_rate` | held | This chat has already had a burst of automatic replies. |
| `message_too_long` | held | One part of the draft is over the length limit. |
| `too_many_parts` | held | The draft is split into more messages than the limit. |
| `link_not_allowed` | held | The draft contains a web address that is not an exact allow-listed link. |
| `contact_details` | held | The draft gives out contact details or suggests continuing elsewhere. |
| `duplicate_text` | held | Identical wording has already gone out to too many chats today. |
| `daily_chat_cap` | held | This chat has used its daily allowance of automatic replies. |
| `new_chat_cap_zero` | held | First replies to new chats are switched off. |
| `newer_draft` | superseded | A later draft took its place. |
| `newer_message` | superseded | The customer wrote again, so this answers an outdated message. |
| `person_answered` | superseded | A teammate has already replied. |
| `hourly_chat_cap` | waiting | This chat is at its hourly limit; the draft will be retried. |
| `new_chat_hourly_cap` | waiting | Too many first replies this hour; the draft will be retried. |

One more outcome, `refused`, belongs to the cost governor (below): the draft was never written because the budget said no.

## Bring your own lists

The words and patterns a guard looks for are data, not code. The shipped lists are short starter examples, invented for this repo and meant to be replaced with your own; they will miss real-world phrasings. Write a JSON file with any of these keys; keys you leave out keep the starter values:

```json
{
  "stopWhole": ["stop", "unsubscribe"],
  "stopInside": ["never write me again"],
  "injection": ["ignore the setup text"],
  "aiDenial": ["i(?:'m| am) not an? bot"],
  "offPlatform": ["find me on"],
  "allowedLinks": ["https://shop.example.com/menu"],
  "topLevelDomains": ["com", "ca", "dev"],
  "ownHandles": ["@brightloaf"]
}
```

```ts
import { Engine, loadLists, seeded } from "./src/index.ts";

const engine = new Engine({ clock: Date.now, random: seeded(1), lists: loadLists("my-lists.json") });
```

Entries in the pattern lists are regular expressions, matched against text that has been normalised first (see below). A bad pattern or an unknown key throws when the file is loaded, not when a customer is waiting.

Normalisation is shared by the injection screen, the link check and the contact check. It applies NFKC, removes invisible characters (Unicode category Cf), and reads a non-ASCII punctuation mark sitting between two letters or digits as a dot. There are no look-alike tables. Instead, a mixed-script check holds any word that mixes Latin letters with Cyrillic or Greek ones, which is the simplest form of the mixed-script detection described in Unicode TR39; a whole word in one alphabet passes. Links are matched against the allow-list on the raw text, token by token, so a look-alike or hidden-character link never turns into an allowed one.

## Configuration

Numbers live in `src/config.ts` as one object: delay range, hourly and daily caps per chat, the new-chat cap, minimum gaps between sends and between the parts of one reply, length and part caps, the loop thresholds, the duplicate limit. The values shipped are examples for an invented shop. Some real limits come from the channel's own platform rules and some are your own safety choices; the code does not know which, so decide that per channel.

## Why rules are code, not prompt

- A prompt is a request. A rule in code runs every time, whatever the model was shown.
- Text the model reads can contain instructions. A check that runs outside the model cannot be talked out of its job.
- A code rule has a test that fails when the rule is removed. A sentence in a prompt does not.
- Holds are explainable. "contact_details" says what to look at; "the model decided not to" does not.
- The model can still help: `check_draft` is an optional read-only tool definition that runs the same checks and returns the reason, so a model can fix a draft before handing it in. It has no send, no write and no platform call.

## Cost governor and approval gate

Two smaller pieces cover the other places an agent can do damage.

`src/governor.ts` checks every model run before it starts. A route table maps a task type to a provider, a model and per-run limits. The checks run in a fixed order and return a typed refusal: `provider_key_missing`, `paid_provider_ceiling`, `daily_token_ceiling`, `daily_cost_ceiling`, `background_throttled`, `task_type_daily_tokens`. Cache reads count at a tenth against the daily allowance. Background work is refused first, before the hard ceiling, so interactive work outlives it. A paid provider is refused if spent plus the route's maximum would pass the monthly cap, and a cap of zero turns paid providers off. A tenant prefix gives a walled-off set of ceilings. A boost is a config entry with an end time, after which the base ceiling returns by itself. Every run, refusals included, is a row in the run log and a line in an append-only ledger. Days and months are UTC, and dollar figures are notional on a flat plan.

`src/approval.ts` is the approval gate for tools. Each tool declares a side effect class, which may depend on its input, and anything that leaves the system is `write_external`. `invoke()` validates input, refuses a `write_external` call without an approval token and says exactly what would be sent and to whom, then validates output. A token is random, bound to one tool and the SHA-256 of the exact input (key order ignored), expires after an hour, is used up by its first use, and lives in memory only. A second tier, strong confirm, parks a risky call as a waiting confirmation; with no confirmation hook the call is refused, and a log mode lets it through while recording it.

## Layout

```
src/
  types.ts        reasons, outcomes, draft and chat shapes
  config.ts       example numbers
  lists.ts        starter lists, the JSON loader
  normalize.ts    the shared text clean-up
  guards/         one small file per family of checks, and the fixed order in index.ts
  pipeline.ts     first reason wins, fail closed, "without one guard" for tests
  pacing.ts       delays, caps, new-chat cap, gaps
  audit.ts        the log, and the queue and caps derived from it
  engine.ts       submit, send-time recheck, stop handling, the list for a person
  tool.ts         the read-only check_draft tool definition
  governor.ts     cost governor
  approval.ts     approval gate
examples/demo.ts  twelve invented chats through the pipeline
test/             one named test per reason, hostile text, a seeded harness, governor, approval
```

## Setup

Node 22.18 or newer (type stripping is on by default there), so nothing is compiled. There are no runtime dependencies; `typescript` and `@types/node` are dev dependencies for type checking only.

```
pnpm install
```

## Use

```
pnpm demo
```

The demo runs twelve invented chats with pre-written drafts through the pipeline and prints one line per draft with its outcome and reason, then the list of chats that need a person. It makes no model calls.

```ts
import { Engine, seeded } from "./src/index.ts";

const engine = new Engine({
  clock: Date.now,
  random: seeded(1),
  onSend: (chat, parts, offsetsMs) => { /* the only place a message leaves the library */ },
});
engine.setMasterSwitch(true, "user:owner"); // the switch starts off
const outcome = engine.submitDraft(draft);  // queued, waiting, held, superseded or refused
engine.tick();                              // call on a timer: send-time recheck, then send
```

## Tests

```
pnpm test
pnpm typecheck
```

There is one named test for every hold reason, written with a helper that runs the same scenario twice, once as shipped and once with that guard removed (or the cap loosened), and asserts that the outcome changes. A test that passes with its guard off would be useless, and this makes that case fail. Hostile text has its own tests: words that mix alphabets (look-alike letters), zero-width characters, spelled-out domains and query strings on an allowed link. A seeded random harness drives many fake chats through the whole path and checks, on every send, that no cap was passed, no stopped chat was written to, and no link off the allow-list went out; the same seed gives the same audit log. The governor and the approval gate have their own tests. Nothing touches the network.

## Notes

- Fail closed: a guard that throws counts as a hold, a draft for an unknown chat is held, and the master switch starts off.
- A stop silence is lifted only by a person turning the chat back on.
- The word lists are small on purpose and will miss things. They are a starting point for your own, and a person reads every held draft.
- Some checks will hold harmless text (an order number that looks like a phone number, a draft with a domain-like word). Holding is the cheap mistake here.
- All names, chats, links and numbers in the repo are invented. `example.com` and `.test` domains are reserved for examples.

## Licence

MIT
