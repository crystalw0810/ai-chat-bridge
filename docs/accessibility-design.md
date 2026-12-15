# Accessibility design notes

This tool started from a simple question: what would it take for someone who will never install an AI app to benefit from AI anyway?

## Principles

1. **Meet people where they already are.** Adoption is not a training problem if there is nothing new to learn. The assistant is a contact in the app they open every day.
2. **Their language, not ours.** The bridge does not assume English. Wording it adds on its own is configurable (`BRIDGE_PENDING_PREFIX`, `BRIDGE_BUSY_NOTICE`, `BRIDGE_QUOTE_LABEL`), and the assistant's tone and language come from per-person instructions in the backend.
3. **Speak instead of type.** Voice messages are forwarded as the transcript the chat app already produced.
4. **Make setup a shared five-minute moment, not a solo task.** One QR scan with a helper is the whole setup for the person.
5. **Fail gently.** If a reply cannot be delivered right away, it is queued and delivered when the person next writes, with a short note saying it is a late reply, instead of being dropped silently. A long answer gets a "still working on it" message instead of silence.
6. **Protect people by default.** Fail-closed allowlists and per-person memory mean a mistake is more likely to leave the assistant silent than to expose someone's conversation.
7. **Support a helper, do not replace one.** The design assumes a trusted helper (family member, caregiver, teacher, community organization) who sets it up and can adjust it. It is not meant to replace human support.

## Things worth testing with real users before relying on this

- Whether people notice and understand a delayed reply.
- Whether the "still working" notice is reassuring or confusing.
- Whether voice transcripts are accurate enough for their accent or dialect.
- Whether people understand what the assistant can and cannot do, and what to do when it is wrong.
