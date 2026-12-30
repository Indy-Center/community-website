/**
 * Airports by FAA identifier, as the CMS and its airport pages have them: "KIND" and "ind" are IND.
 * Only a K and three letters is an ICAO code for one; an identifier such as OH36 stays as it is.
 */
export const airportCode = (text: string) =>
	text
		.trim()
		.toUpperCase()
		.replace(/^K([A-Z]{3})$/, '$1');

/** The airports typed into the event form ("KIND, CVG"), each once, in the order typed. */
export const parseAirports = (text: string) => [
	...new Set(
		text
			.split(/[\s,]+/)
			.filter(Boolean)
			.map(airportCode)
	)
];

export const isAirportCode = (code: string) => /^[A-Z0-9]{3,4}$/.test(code);
