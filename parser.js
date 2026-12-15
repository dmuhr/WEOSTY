//-------------------------------------------------------------
// WEOSTY PARSER, for Lightkey and Ableton Live
// by Diego Muhr
//
// Inlets:
//   0  note list   (note, velocity)        from midiparse
//   1  CC list     (cc, value)             from midiparse
//   2  automation  (0..127)                from live.slider
//   3  dictionary  (pattr settings)        from route dictionary
//   4  monitor     (0..127)                from live.slider
// Outlets:
//   0  OSC command string
//   1  UI messages (show/hide controls)
//   2  monitor value
//-------------------------------------------------------------
inlets = 5;
outlets = 3;
autowatch = 1;

var INLET_NOTE       = 0;
var INLET_CC         = 1;
var INLET_AUTOMATION = 2;
var INLET_SETTINGS   = 3;
var INLET_MONITOR    = 4;

var OUTLET_OSC     = 0;
var OUTLET_UI      = 1;
var OUTLET_MONITOR = 2;

var MODE_NOTE       = 0;
var MODE_CC         = 1;
var MODE_AUTOMATION = 2;

var FN_ON_OFF = 0;
var FN_TOGGLE = 2;

var MAX_FADE_IN  = 90;
var MAX_FADE_OUT = 9999;

//-------------------------------------------------------------
// LIGHTKEY FUNCTIONS
//   Index = selectedFunction from the UI menu.
//   The 0..127 input is mapped onto [min..max], in Lightkey's own
//   units (Lightkey User Guide, "Modifiers" and "OSC > Live view"):
//     percent values are 0.0..1.0 (1.0 = 100%), angles in degrees,
//     color temperature in Kelvin, speed as a factor (1.0 = normal).
//   decimals: 0 sends whole numbers (default: 3 decimals, as floats).
//   steps: send one of these strings instead of a number.
//   On/Off (0) and Toggle (2) send no value (only an optional fade).
//-------------------------------------------------------------
var BEAT_MULTIPLIERS = [
    "/12", "/11", "/10", "/9", "/8", "/7", "/6", "/5", "/4", "/3", "/2",
    "x1",
    "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x9", "x10", "x11", "x12"
];

var FUNCTIONS = [
    { name: "activate" },                                               // 0  On/Off
    { name: "intensity",        min: 0,     max: 1 },                   //    0..100%
    { name: "toggle" },                                                 // 2
    { name: "speed",            min: 0,     max: 2 },                   //    0 = pause, 1 = normal, 2 = double
    { name: "beatMultiplier",   steps: BEAT_MULTIPLIERS },              //    /12 .. x1 .. x12
    { name: "timeOffset",       min: 0,     max: 1 },                   //    0..100%, added
    { name: "fadeTime",         min: 0,     max: 2 },                   //    0..200% of the cue's fade
    { name: "dimmer",           min: 0,     max: 1 },                   //    0..100%
    { name: "hue",              min: 0,     max: 360, decimals: 0 },    //    degrees, added
    { name: "colorTemperature", min: -5000, max: 5000, decimals: 0 },   //    Kelvin, added
    { name: "greenSaturation",  min: -1,    max: 1 },                   //    -100..+100%, added
    { name: "xfadeToColor",     min: 0,     max: 1 },                   //    0..100%
    { name: "panAngle",         min: -180,  max: 180, decimals: 0 },    //    degrees, added
    { name: "tiltAngle",        min: -180,  max: 180, decimals: 0 },    //    degrees, added
    { name: "focus",            min: 0,     max: 2 },                   //    0..200%
    { name: "zoomAngle",        min: 0,     max: 2 },                   //    0..200%
    { name: "irisSize",         min: 0,     max: 1 },                   //    0..100%
    { name: "frostAmount",      min: 0,     max: 1 },                   //    0..100%
    { name: "fogAmount",        min: 0,     max: 1 }                    //    0..100%
];

//-------------------------------------------------------------
// SETTINGS (filled from the pattr dict)
//-------------------------------------------------------------
var pageName         = null;
var cueName          = null;
var frameName        = null;
var fadeIn           = 0.0;
var fadeOut          = 0.0;
var inputFilterMode  = MODE_NOTE;
var inputFilterMidi  = 0;
var inputFilterCC    = 0;
var selectedFunction = FN_ON_OFF;
var hold             = false;

//-------------------------------------------------------------
// STATE
//-------------------------------------------------------------
// Safety gate: CC and automation only pass while a MIDI note (any note)
// is held on the track. This is intentional, do not remove.
var notePresent = false;

// Continuous inputs (CC and automation)
var lastOn      = false; // was the last continuous value above 0?
var lastMessage = null;  // last OSC string sent from a continuous input

function resetContinuousState() {
    lastOn = false;
    lastMessage = null;
}

//-------------------------------------------------------------
// HELPERS
//-------------------------------------------------------------
function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

// Note velocity: map [1..126] linearly onto [0..127]; 0 and 127 pass through.
function scaleVelocity(raw) {
    var c = clamp(raw, 0, 127);
    if (c === 0 || c === 127) return c;
    return Math.round((c - 1) * 127 / 126.0);
}

// Map 0..127 onto the function's range, in Lightkey units.
function functionValue(fn, value) {
    var x = clamp(value, 0, 127) / 127;
    if (fn.steps) return fn.steps[Math.round(x * (fn.steps.length - 1))];
    var v = fn.min + (fn.max - fn.min) * x;
    return fn.decimals === 0 ? String(Math.round(v)) : v.toFixed(3);
}

// Returns null for empty or placeholder ("...") names; spaces become "_".
function sanitizeName(str) {
    if (!str || str === "...") return null;
    var trimmed = String(str).trim();
    if (trimmed.length === 0) return null;
    return trimmed.replace(/\s+/g, "_");
}

// " <seconds>" when the fade is non-zero, otherwise "".
function fadeArg(seconds, max) {
    var f = clamp(seconds, 0, max);
    return f > 0 ? " " + f : "";
}

//-------------------------------------------------------------
// BUILD OSC COMMAND
//   value: 0..127 input.  on: whether the input counts as "pressed"
//   (decides activate vs deactivate for On/Off).
//   Returns the command string, or null after reporting an error.
//-------------------------------------------------------------
function buildOscCommand(value, on) {
    var page = sanitizeName(pageName);
    if (!page) {
        outlet(OUTLET_OSC, "ERROR: no page name");
        return null;
    }
    var cue = sanitizeName(cueName);
    if (!cue) {
        outlet(OUTLET_OSC, "ERROR: no cue name");
        return null;
    }
    var frame = sanitizeName(frameName);

    var path = "/live/" + page + "/";
    if (frame) path += "frame/" + frame + "/";
    path += "cue/" + cue + "/";

    if (selectedFunction === FN_ON_OFF) {
        return path + (on
            ? "activate"   + fadeArg(fadeIn,  MAX_FADE_IN)
            : "deactivate" + fadeArg(fadeOut, MAX_FADE_OUT));
    }
    if (selectedFunction === FN_TOGGLE) {
        return path + "toggle" + fadeArg(fadeIn, MAX_FADE_IN);
    }
    var fn = FUNCTIONS[selectedFunction];
    if (!fn) {
        outlet(OUTLET_OSC, "ERROR: unknown function " + selectedFunction);
        return null;
    }
    return path + fn.name + " " + functionValue(fn, value);
}

function isSwitchFunction() {
    return selectedFunction === FN_ON_OFF || selectedFunction === FN_TOGGLE;
}

//-------------------------------------------------------------
// UI VISIBILITY
//-------------------------------------------------------------
function updateUI() {
    outlet(OUTLET_UI, "hide fadeIn hidden "  + (isSwitchFunction() ? 0 : 1));
    outlet(OUTLET_UI, "hide fadeOut hidden " + (selectedFunction === FN_ON_OFF ? 0 : 1));

    outlet(OUTLET_UI, "hide inputFilterMidi hidden " + (inputFilterMode === MODE_NOTE ? 0 : 1));
    outlet(OUTLET_UI, "hide inputFilterCC hidden "   + (inputFilterMode === MODE_CC   ? 0 : 1));
}

//-------------------------------------------------------------
// SETTINGS (inlet 3)
//-------------------------------------------------------------
function pattrInfo(dictName) {
    var d = new Dict(dictName);

    pageName         = d.get("pageName");
    cueName          = d.get("cueName");
    frameName        = d.get("frameName");
    fadeIn           = d.get("fadeIn");
    fadeOut          = d.get("fadeOut");
    inputFilterMode  = d.get("inputFilterMode");
    inputFilterMidi  = d.get("inputFilterMidi");
    inputFilterCC    = d.get("inputFilterCC");
    selectedFunction = d.get("selectedFunction");
    hold             = !!d.get("hold");

    resetContinuousState();
    updateUI();
}

//-------------------------------------------------------------
// INPUTS
//-------------------------------------------------------------
function send(value, on) {
    var msg = buildOscCommand(value, on);
    if (msg === null) return;
    outlet(OUTLET_OSC, msg);
    outlet(OUTLET_MONITOR, value);
}

// Notes: every note-on fires (velocity rescaled); note-off fires unless Hold.
function inputNote(note, velocity) {
    // Any note opens/closes the CC/automation gate, whatever the mode.
    // Each new gate opening starts fresh, so the next value is sent.
    if (velocity > 0 && !notePresent) resetContinuousState();
    notePresent = velocity > 0;

    if (inputFilterMode !== MODE_NOTE || note !== inputFilterMidi) return;
    var on = velocity > 0;
    if (!on && hold) return;
    send(on ? scaleVelocity(velocity) : 0, on);
}

// CC and automation: only while a note is held (see notePresent).
//   Values pass through unscaled (decimals kept).
//   On/Off, Toggle: fire only when the value crosses 0 (0 = off, >0 = on).
//   Other functions: fire whenever the outgoing message changes.
//   Hold ignores 0 in both cases.
function handleContinuous(raw) {
    var value = clamp(raw, 0, 127);
    var on = value > 0;

    if (isSwitchFunction()) {
        if (on === lastOn) return;
        lastOn = on;
        if (!on && hold) return;
        send(value, on);
        return;
    }

    if (!on && hold) return;
    var msg = buildOscCommand(value, on);
    if (msg === null || msg === lastMessage) return;
    lastMessage = msg;
    outlet(OUTLET_OSC, msg);
    outlet(OUTLET_MONITOR, value);
}

function inputCC(cc, value) {
    if (inputFilterMode !== MODE_CC || cc !== inputFilterCC || !notePresent) return;
    handleContinuous(value);
}

function inputAutomation(value) {
    if (inputFilterMode !== MODE_AUTOMATION || !notePresent) return;
    handleContinuous(value);
}

// Monitor slider: manual test fader; sends its value as-is, every time.
function inputMonitor(value) {
    send(value, value > 0);
}

//-------------------------------------------------------------
// MESSAGE ROUTING
//-------------------------------------------------------------
function list() {
    var args = arrayfromargs(arguments);
    if (args.length < 2) return;
    if (inlet === INLET_NOTE)    inputNote(args[0], args[1]);
    else if (inlet === INLET_CC) inputCC(args[0], args[1]);
}

// The live.sliders send floats; keep the decimals for smooth curves.
function msg_float(val) {
    if (inlet === INLET_AUTOMATION)   inputAutomation(val);
    else if (inlet === INLET_MONITOR) inputMonitor(val);
}

function msg_int(val) {
    msg_float(val);
}

function anything() {
    if (inlet === INLET_SETTINGS) pattrInfo(messagename);
}
