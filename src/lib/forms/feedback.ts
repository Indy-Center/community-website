import z from 'zod';

// What pilots submit. Status isn't here: new feedback is always pending, and staff move it on.
export const feedbackSchema = z.object({
	controllerId: z.string().min(1, 'Please select a controller'),
	// Poor, Fair, Good, Very Good, Excellent
	rating: z.enum(['poor', 'fair', 'good', 'very_good', 'excellent']).default('' as 'poor'),
	// A radio name from the CMS catalogue, like Indy Center; the action checks it's one of them
	position: z.string().trim().min(1, 'Please select a position'),
	// The submitters callsign (optional)
	callsign: z.string().optional(),
	// Comments field
	feedback: z.string().optional()
});
