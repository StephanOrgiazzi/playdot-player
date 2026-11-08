// PLAY. ambient borders: fills the letterbox and pillarbox areas with a soft glow of the picture.
//
// Needs vo=gpu-next and keepaspect=no: only then does the OUTPUT hook cover the whole window. mpv
// stretches the video across the window, and the final pass fits it back to its real shape.
// keepaspect=no also makes mpv ignore display aspect and video-zoom, so the player passes both in.

//!PARAM ambient_picture_aspect
//!DESC Displayed aspect ratio of the picture, 0 falls back to the source size
//!TYPE float
//!MINIMUM 0.0
//!MAXIMUM 100.0
0.0

//!PARAM ambient_zoom
//!DESC Picture zoom, as a base-2 logarithm like video-zoom
//!TYPE float
//!MINIMUM -20.0
//!MAXIMUM 20.0
0.0

//!HOOK OUTPUT
//!BIND HOOKED
//!SAVE AMBIENT_SMALL
//!WIDTH 64
//!HEIGHT 36
//!DESC Ambient border: downsample

// HOOKED holds the whole stretched picture, so this needs no picture geometry.
vec4 hook() {
    const int TAPS = 6;
    vec2 texel = 1.0 / vec2(64.0, 36.0);
    vec2 corner = HOOKED_pos - 0.5 * texel;
    vec3 color = vec3(0.0);
    for (int y = 0; y < TAPS; y++) {
        for (int x = 0; x < TAPS; x++) {
            color += HOOKED_tex(corner + (vec2(x, y) + 0.5) / float(TAPS) * texel).rgb;
        }
    }
    return vec4(color / float(TAPS * TAPS), 1.0);
}

//!HOOK OUTPUT
//!BIND AMBIENT_SMALL
//!SAVE AMBIENT_GLOW
//!WIDTH 64
//!HEIGHT 36
//!DESC Ambient border: blur

vec4 hook() {
    const int RADIUS = 4;
    const float SIGMA = 2.2;
    vec3 color = vec3(0.0);
    float total = 0.0;
    for (int y = -RADIUS; y <= RADIUS; y++) {
        for (int x = -RADIUS; x <= RADIUS; x++) {
            vec2 offset = vec2(x, y);
            float weight = exp(-dot(offset, offset) / (2.0 * SIGMA * SIGMA));
            color += weight * AMBIENT_SMALL_tex(AMBIENT_SMALL_pos + offset * AMBIENT_SMALL_pt).rgb;
            total += weight;
        }
    }
    return vec4(color / total, 1.0);
}

//!HOOK OUTPUT
//!BIND HOOKED
//!BIND AMBIENT_GLOW
//!DESC Ambient border: compose

vec4 hook() {
    const float REFLECTION_SCALE = 0.5;
    const float FALLOFF_POWER = 1.4;
    const float SATURATION = 1.15;

    vec2 window = HOOKED_size;
    float aspect = ambient_picture_aspect > 0.0 ? ambient_picture_aspect : input_size.x / input_size.y;
    vec2 fitted = window.x / window.y > aspect
        ? vec2(window.y * aspect, window.y)
        : vec2(window.x, window.x / aspect);
    // Whole pixels keep the edges crisp and leave a picture that already fits the window untouched.
    vec2 size = floor(fitted * pow(2.0, ambient_zoom) + 0.5);
    vec2 origin = floor((window - size) * 0.5 + 0.5);

    vec2 position = HOOKED_pos * window;
    vec2 uv = (position - origin) / size;
    vec2 edge = clamp(uv, 0.0, 1.0);
    if (uv == edge) {
        return vec4(HOOKED_tex(uv).rgb, 1.0);
    }

    vec2 reach = max(origin, vec2(1.0));
    vec2 distanceFromPicture = max(origin - position, position - origin - size);
    vec2 fadeByAxis = 1.0 - clamp(distanceFromPicture / reach, 0.0, 1.0);
    float fade = fadeByAxis.x * fadeByAxis.y;

    vec3 glow = AMBIENT_GLOW_tex(clamp(edge + (edge - uv) * REFLECTION_SCALE, 0.0, 1.0)).rgb;
    float luma = dot(glow, vec3(0.2126, 0.7152, 0.0722));
    return vec4(max(mix(vec3(luma), glow, SATURATION), 0.0) * pow(fade, FALLOFF_POWER), 1.0);
}
