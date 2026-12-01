// ============================================================================
// Quantities za Material Budget (BOQ ya kawaida ya jengo la ukubwa wa kati,
// mf. jengo la ghorofa 2 ~ 800m²). Tumia `--scale` kuongeza/kupunguza.
//
//  • OVERRIDES — quantity maalum kwa material kuu (jina kama lilivyo kwenye
//    constructionMaterials.js au products zako). Namba = kwa unit ya catalog;
//    object { Lengths: 900, Tonnes: 9.6 } = kwa unit husika ya product. Kama unit
//    ya product hailingani, quantity ya DEFAULT_BY_UNIT inatumika.
//  • DEFAULT_BY_UNIT — kwa material nyingine zote, kulingana na unit.
//  • MAX_LINE_TOTAL — kikomo: vitu vya bei kubwa (mf. septic tank, solar heater)
//    havipewi quantity kubwa (qty = MAX_LINE_TOTAL / bei, angalau 1).
// ============================================================================

const OVERRIDES = {
  // Cement & concrete
  "Cement OPC 42.5": 1500,
  "Cement PPC 32.5": 400,
  "Cement OPC 52.5R": 100,
  "White Cement 25kg": 40,
  "Masonry Cement 50kg": 200,
  "Tofali za 4 inch": 4000,
  "Tofali za 6 inch": 15000,
  "Tofali za 8 inch": 20000,
  "Ready-mix Concrete C25": 150,
  "Ready-mix Concrete C30": 80,
  "Lean Concrete C10 (Blinding)": 25,
  "Tile Adhesive 20kg": 250,
  "Tile Grout 2kg": 150,
  "Paving Blocks 60mm": 400,
  "Paving Blocks 80mm": 300,
  "Kerb Stones 150x300x900": 250,
  // Sand & aggregates
  "Mchanga (River Sand)": 80,
  "Mchanga (Pit Sand)": 40,
  "Mchanga wa Plasta (Fine Sand)": 40,
  "Kokoto 20mm": 60,
  "Kokoto 10mm": 20,
  "Ballast": 30,
  "Hardcore (Mawe ya Msingi)": 40,
  "Murram (Moramu)": 30,
  // Steel — kwa unit zote mbili (lengths za 12m au tonnes; 1 length mm12 ≈ 10.7kg)
  "Nondo mm8": { Lengths: 400, Tonnes: 1.9 },
  "Nondo mm10": { Lengths: 600, Tonnes: 4.4 },
  "Nondo mm12": { Lengths: 900, Tonnes: 9.6 },
  "Nondo mm16": { Lengths: 500, Tonnes: 9.5 },
  "Nondo mm20": { Lengths: 200, Tonnes: 5.9 },
  "Binding Wire": 400,
  "BRC Mesh A142": 60,
  "BRC Mesh A193": 80,
  // Timber & formwork
  "Timber 2\"x4\"": 1500,
  "Timber 2\"x6\"": 400,
  "Timber 2\"x2\"": 800,
  "Marine Plywood 18mm (Shuttering)": 150,
  "Plywood 12mm (4x8)": 60,
  "Eucalyptus Poles 3m": 400,
  "Steel Props Adjustable": 150,
  // Roofing
  "Mabati 28G (3m)": 600,
  "Ridge Cap (Plain)": 60,
  "Roofing Nails (Umbrella Head)": 60,
  "Gutters PVC 4\"": 40,
  "Downpipe PVC 3\"": 20,
  // Finishes
  "Paint Emulsion (White)": 800,
  "Weatherguard Exterior Paint": 500,
  "Primer Undercoat": 400,
  "Wall Putty / Skimming 20kg": 300,
  "Floor Tiles 60x60": 1200,
  "Wall Tiles 25x40": 400,
  "Gypsum Board 9mm (4x8)": 300,
  // Electrical
  "Cable 1.5mm2 Single Core": 30,
  "Cable 2.5mm2 Single Core": 30,
  "Cable 4mm2 Single Core": 10,
  "PVC Conduit 20mm": 600,
  "PVC Conduit 25mm": 300,
  "Switch Single Way": 120,
  "Socket 13A": 150,
  "LED Bulb 15W": 200,
  // Plumbing
  "PPR Pipe 20mm": 250,
  "PPR Pipe 25mm": 120,
  "Sewer Pipe PVC 4\"": 60,
  "WC Pan Close Coupled": 24,
  "Wash Basin 550mm": 24,
  // Fasteners
  "Nails 3 inch": 300,
  "Nails 4 inch": 300,
};

const DEFAULT_BY_UNIT = {
  Bags: 100,
  Loads: 10,
  Tonnes: 5,
  Pieces: 40,
  Kilograms: 100,
  Sheets: 20,
  Litres: 100,
  Metres: 150,
  "Square Metres": 100,
  "Cubic Metres": 20,
  Rolls: 10,
  Lengths: 50,
  Sets: 10,
  Pairs: 20,
  Boxes: 10,
  Packets: 20,
  Coils: 5,
  Drums: 5,
};
const DEFAULT_QTY = 20;
const MAX_LINE_TOTAL = 10000000; // TZS

module.exports = { OVERRIDES, DEFAULT_BY_UNIT, DEFAULT_QTY, MAX_LINE_TOTAL };
