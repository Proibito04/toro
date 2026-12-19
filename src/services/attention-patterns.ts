/** Direct questions, requests and meeting proposals in Italian or English. */
export const ASK_PATTERN =
  /\?|\b(puoi|potresti|riesci|riusciresti|ti va|ti andrebbe|sei liber[oa]|hai tempo|ci vediamo|vediamoci|ci sentiamo|sentiamoci|possiamo|facciamo|mi fai|mi faresti|mi mandi|mi dici|mi aiuti|quando sei|dove sei|chiamami|richiamami|fammi sapere|confermami|mi confermi|appena puoi|quando puoi|scrivimi|mandami|girami|can you|could you|would you|are you free|do you have time|let'?s meet|shall we|can we|call me|let me know|get back to me|send me|ping me|please confirm)\b/i;

/** Non-text DM placeholders worth surfacing quietly on the Alerts board. */
export const MEDIA_ATTENTION_PATTERN = /^\[(voice note|video note|audio|file(?:: [^\]]+)?)\]$/i;
