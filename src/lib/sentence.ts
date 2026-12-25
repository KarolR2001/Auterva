/** Ends a sentence with a name that may already end with a full stop: "Zeta Sp. z o.o." never gets a second one (#553). */
export const endSentence = (text: string) => (text.endsWith(".") ? text : `${text}.`);
