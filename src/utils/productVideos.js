const MAX_VIDEOS = 5;
const MAX_DURATION_SECONDS = 30;
/** Encoders pad the last frame or audio packet, so a "30 second" export often reads 30.02-30.4s. */
const DURATION_TOLERANCE_SECONDS = 0.5;
const ORIENTATIONS = ['original', 'portrait', 'square', 'landscape'];

const isHttpUrl = (value) => {
    try {
        return ['http:', 'https:'].includes(new URL(String(value)).protocol);
    } catch {
        return false;
    }
};

const positiveOrNull = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : null;
};

/**
 * Read the product form's `Gallery_Videos` field (a JSON array).
 * `position` is the number of pictures shown before the video: 0 is the start.
 *
 * @returns {{ videos?: Array, error?: string }} `videos` is undefined when the
 *   form did not send the field, so an older admin build keeps stored videos.
 */
function parseProductVideos(raw) {
    if (raw === undefined || raw === null) return {};

    let list = raw;
    if (typeof raw === 'string') {
        try {
            list = JSON.parse(raw);
        } catch {
            return { error: 'Product videos could not be read' };
        }
    }
    if (!Array.isArray(list)) return { error: 'Product videos could not be read' };
    if (list.length > MAX_VIDEOS) {
        return { error: `A product can have up to ${MAX_VIDEOS} videos` };
    }

    const videos = [];
    for (const item of list) {
        if (!isHttpUrl(item?.url)) return { error: 'A product video has no valid address' };

        const duration = positiveOrNull(item.duration);
        if (duration === null) return { error: 'The length of a product video is missing' };
        if (duration > MAX_DURATION_SECONDS + DURATION_TOLERANCE_SECONDS) {
            return { error: `Product videos can be up to ${MAX_DURATION_SECONDS} seconds long` };
        }

        videos.push({
            filename: item.filename ? String(item.filename) : null,
            url: String(item.url),
            posterUrl: isHttpUrl(item.posterUrl) ? String(item.posterUrl) : null,
            altText: item.altText ? String(item.altText) : '',
            position: Math.max(0, Math.trunc(Number(item.position)) || 0),
            muted: item.muted !== false,
            orientation: ORIENTATIONS.includes(item.orientation) ? item.orientation : 'original',
            duration,
            width: positiveOrNull(item.width),
            height: positiveOrNull(item.height),
        });
    }
    return { videos };
}

/** Videos after a removed picture move up one place, so they stay between the same pictures. */
function shiftVideosAfterImageRemoval(videos, removedIndex) {
    return (videos || []).map((video) => {
        const plain = typeof video.toObject === 'function' ? video.toObject() : video;
        return plain.position > removedIndex ? { ...plain, position: plain.position - 1 } : plain;
    });
}

module.exports = { parseProductVideos, shiftVideosAfterImageRemoval, MAX_VIDEOS, MAX_DURATION_SECONDS };
