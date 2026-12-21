# Toro ideas

## Contacts

- [ ] **Refresh phone contact photos from WhatsApp.** Use Toro’s existing WhatsApp connection to copy visible profile photos into the [CardDAV address book](docs/integrations.md#calendars-and-contacts). The updated photos reach the phone through its normal contact sync.
  - Make automatic sync opt-in. Run it at most once a day and check each contact at most once in any 24-hour period.
  - Include only saved contacts the user messaged directly on WhatsApp in the past 24 hours. Skip ignored chats, group activity and ambiguous matches.
  - Fill missing photos and refresh photos Toro previously synced. Preserve manually chosen photos unless the user explicitly requests a replacement.
  - Leave the contact untouched if the WhatsApp photo is unchanged, private or unavailable.
  - Back up the original card and photo before replacing a picture. Skip the update if the card changed during the lookup.
