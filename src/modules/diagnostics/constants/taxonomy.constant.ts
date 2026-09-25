export const TAXONOMY_VERSION = '2026.1';

export interface TaxonomyCatalogItem {
  code: string;
  label: string;
  description?: string;
}

export const APPLIANCE_SYMPTOMS: Record<string, TaxonomyCatalogItem[]> = {
  AIR_CONDITIONER: [
    { code: 'AC_NO_COOLING', label: 'No Cooling (Blower blowing room temp air)' },
    { code: 'AC_LOW_COOLING', label: 'Low Cooling / Inadequate Drop in Temp' },
    { code: 'AC_WATER_LEAK_INDOOR', label: 'Water Leaking / Dripping Inside Room' },
    { code: 'AC_NOISY_OPERATION', label: 'Unusual Noise from Indoor or Outdoor Unit' },
    { code: 'AC_POWER_DEAD_MCB_TRIP', label: 'AC Not Turning On / Tripping MCB' },
    { code: 'AC_FOUL_SMELL', label: 'Musty / Burnt / Chemical Odor' },
    { code: 'AC_ERROR_CODE_DISPLAY', label: 'Flashing LED / Error Code on Display' },
  ],
  WASHING_MACHINE: [
    { code: 'WM_NOT_DRAINING', label: 'Water Not Draining Out' },
    { code: 'WM_NOT_SPINNING', label: 'Drum Not Spinning / No Agitation' },
    { code: 'WM_EXCESSIVE_VIBRATION', label: 'Violent Shaking or Thumping During Spin' },
    { code: 'WM_WATER_NOT_FILLING', label: 'Water Not Entering Drum / Inlet Error' },
    { code: 'WM_DOOR_LOCKED_STUCK', label: 'Door Locked / Handle Jammed' },
    { code: 'WM_WATER_LEAKING_BOTTOM', label: 'Water Puddling Under Machine' },
    { code: 'WM_POWER_DEAD', label: 'No Display / Machine Completely Dead' },
  ],
  REFRIGERATOR: [
    { code: 'FRIDGE_NO_COOLING_BOTH', label: 'Both Freezer and Fresh Food Warm' },
    { code: 'FRIDGE_FREEZER_OK_CABINET_WARM', label: 'Freezer Cooling but Refrigerator Compartment Warm' },
    { code: 'FRIDGE_EXCESSIVE_FROST', label: 'Heavy Frost / Ice Buildup on Coils' },
    { code: 'FRIDGE_CLICKING_SOUND', label: 'Compressor Clicking Every Few Minutes (Not Starting)' },
    { code: 'FRIDGE_WATER_LEAK_INSIDE', label: 'Water Pooling Under Veggie Crisper Tray' },
    { code: 'FRIDGE_BODY_OVERHEATING', label: 'External Metal Side Walls Abnormally Hot' },
  ],
  GEYSER: [
    { code: 'GEYSER_NO_HOT_WATER', label: 'Water Coming Out Cold / Indicator On' },
    { code: 'GEYSER_SLOW_HEATING', label: 'Taking Excessive Time to Heat Water' },
    { code: 'GEYSER_TANK_LEAKAGE', label: 'Water Dripping from Tank Base or Piping' },
    { code: 'GEYSER_STEAM_OVERPRESSURE', label: 'Excessive Steam / PRV Dripping Constantly' },
    { code: 'GEYSER_CURRENT_SHOCK', label: 'Electric Current / Tingling in Tap Water' },
  ],
  WATER_PURIFIER: [
    { code: 'RO_NO_WATER_FLOW', label: 'No Purified Water Dispensing' },
    { code: 'RO_BAD_TASTE_ODOR', label: 'Water Taste Salty / Unpleasant Smell' },
    { code: 'RO_CONTINUOUS_WASTE_DRAIN', label: 'Reject Water Running Non-Stop' },
    { code: 'RO_LEAKAGE_HOUSING', label: 'Water Leaking from Candle / Filter Housing' },
    { code: 'RO_VIBRATING_PUMP_NOISE', label: 'Booster Pump Making Loud Buzzing Sound' },
  ],
  MICROWAVE_OVEN: [
    { code: 'MW_NOT_HEATING', label: 'Turns On and Rotates but Food Remains Cold' },
    { code: 'MW_SPARKING_INSIDE', label: 'Arcing / Sparking Inside Cavity' },
    { code: 'MW_TURNTABLE_NOT_TURNING', label: 'Glass Plate Not Rotating' },
    { code: 'MW_TOUCHPAD_DEAD', label: 'Buttons / Membrane Touchpad Unresponsive' },
  ],
  OTHER: [
    { code: 'GENERIC_INOPERATIVE', label: 'Appliance Non-Functional / Power Fault' },
    { code: 'GENERIC_ABNORMAL_SOUND', label: 'Abnormal Noise / Vibration' },
    { code: 'GENERIC_MAINTENANCE', label: 'Preventative Routine Maintenance' },
  ],
};

export const APPLIANCE_FINDINGS: Record<string, TaxonomyCatalogItem[]> = {
  AIR_CONDITIONER: [
    { code: 'AC_LOW_SUCTION_PRESSURE', label: 'Suction pressure below spec (indicates low refrigerant or restriction)' },
    { code: 'AC_HIGH_DISCHARGE_PRESSURE', label: 'Discharge pressure excessively high (condenser heat lock)' },
    { code: 'AC_CHOKED_CONDENSER_FINS', label: 'Outdoor coil matted with dust/mud preventing heat rejection' },
    { code: 'AC_CHOKED_EVAPORATOR_FILTERS', label: 'Indoor mesh filters blocked with lint/dirt restricting air' },
    { code: 'AC_CAPACITOR_DRIFT_OUT_OF_SPEC', label: 'Measured capacitance value >10% below nominal rating' },
    { code: 'AC_COMPRESSOR_WINDING_OPEN_GROUND', label: 'Motor windings open-circuit or grounded to casing' },
    { code: 'AC_DRAIN_TRAY_ALGAE_BLOCKAGE', label: 'Drain pan clogged with biofilm sludge' },
    { code: 'AC_COPPER_CORROSION_LEAK_POINT', label: 'Visible oil stain / nitrogen bubbling on copper U-bend' },
    { code: 'AC_PCB_IPM_SHORTED', label: 'Inverter IPM transistor bridge shorted (DC bus fault)' },
  ],
  WASHING_MACHINE: [
    { code: 'WM_DRAIN_FILTER_OBSTRUCTED', label: 'Coin / hair / lint trap completely choked' },
    { code: 'WM_PUMP_MOTOR_OPEN_WINDING', label: 'Drain pump motor winding burnt (no resistance)' },
    { code: 'WM_INLET_VALVE_SOLENOID_DEFECT', label: 'Inlet solenoid coil open or plunger calcified' },
    { code: 'WM_DOOR_LOCK_PTC_BURNT', label: 'Door interlock solenoid / PTC switch failed' },
    { code: 'WM_DRUM_SPIDER_CORRODED', label: 'Alloy drum spider fractured from detergent/hard water corrosion' },
    { code: 'WM_SUSPENSION_DAMPER_LEAK', label: 'Hydraulic/friction damper lost damping resistance' },
    { code: 'WM_DRIVE_BELT_SLIPPED_BROKEN', label: 'V-belt loose, cracked, or fallen off pulley' },
  ],
  REFRIGERATOR: [
    { code: 'FRIDGE_DEFROST_BIMETAL_OPEN', label: 'Bimetal thermostat open-circuit at freezing temp' },
    { code: 'FRIDGE_DEFROST_HEATER_BURNT', label: 'Defrost glass/metal heating element burnt' },
    { code: 'FRIDGE_PTC_START_RELAY_CRACKED', label: 'PTC starter disc shattered (shaking rattle)' },
    { code: 'FRIDGE_EVAPORATOR_FAN_SEIZED', label: 'Freezer blower fan bearing seized or iced over' },
    { code: 'FRIDGE_DOOR_GASKET_GAP', label: 'Magnetic seal deformed allowing ambient moisture infiltration' },
  ],
  GEYSER: [
    { code: 'GEYSER_ELEMENT_CALCIUM_CRUST', label: 'Thick hard-water scale encrusting heating coil' },
    { code: 'GEYSER_THERMOSTAT_CONTACTS_WELDED', label: 'Thermostat points welded closed causing thermal runaway' },
    { code: 'GEYSER_SAFETY_CUTOUT_TRIPPED', label: 'Manual reset high-limit cut-out tripped due to overheat' },
    { code: 'GEYSER_INNER_TANK_PINHOLE_RUST', label: 'Galvanic corrosion breached inner steel vessel' },
  ],
  WATER_PURIFIER: [
    { code: 'RO_SEDIMENT_CARBON_CHOKED', label: 'Pre-filters loaded with silt/mud dropping water pressure' },
    { code: 'RO_MEMBRANE_SCALED_HIGH_TDS', label: 'Membrane pores clogged with salt deposits; high reject ratio' },
    { code: 'RO_BOOSTER_PUMP_HEAD_LEAK', label: 'EPDM diaphragm in pump head ruptured' },
    { code: 'RO_SMPS_POWER_SUPPLY_DEAD', label: '24V/36V DC SMPS outputting 0 volts' },
  ],
  MICROWAVE_OVEN: [
    { code: 'MW_MAGNETRON_FILAMENT_OPEN', label: 'Magnetron vacuum tube filament open or dome pitted' },
    { code: 'MW_HIGH_VOLTAGE_DIODE_SHORT', label: 'HV rectifier diode shorted to chassis' },
    { code: 'MW_DOOR_MICROSWITCH_MISALIGNED', label: 'Interlock microswitches not engaging simultaneously' },
  ],
  OTHER: [
    { code: 'GENERIC_INSPECTION_COMPLETED', label: 'Visual and mechanical inspection concluded' },
  ],
};

export const APPLIANCE_FAULTS: Record<string, TaxonomyCatalogItem[]> = {
  AIR_CONDITIONER: [
    { code: 'RUN_CAPACITOR', label: 'Run Capacitor (Compressor or Fan)' },
    { code: 'EVAPORATOR_INDOOR_COIL', label: 'Indoor Evaporator Cooling Coil' },
    { code: 'CONDENSER_OUTDOOR_COIL', label: 'Outdoor Condenser Heat Exchanger Coil' },
    { code: 'FLARE_JOINT_NUT', label: 'Connecting Brass Flare Nut Joint' },
    { code: 'INVERTER_IPM_PCB_MODULE', label: 'Inverter Power Module (IPM) Main PCB' },
    { code: 'INDOOR_BLOWER_MOTOR', label: 'Indoor Blower Fan Motor' },
    { code: 'OUTDOOR_CONDENSER_MOTOR', label: 'Outdoor Condenser Fan Motor' },
    { code: 'COMPRESSOR_MOTOR', label: 'Hermetic Compressor' },
    { code: 'DRAIN_TRAY_AND_PIPE', label: 'Condensate Drain Tray & Line' },
    { code: 'ELECTRONIC_EXPANSION_VALVE', label: 'Expansion Valve / Capillary Tube' },
    { code: 'TEMPERATURE_THERMISTOR', label: 'Room / Coil Temp Sensor Thermistor' },
  ],
  WASHING_MACHINE: [
    { code: 'DRAIN_PUMP_ASSEMBLY', label: 'Drain Pump & Motor Assembly' },
    { code: 'WATER_INLET_SOLENOID_VALVE', label: 'Water Inlet Valve Solenoid' },
    { code: 'DRUM_SPIDER_AND_BEARING', label: 'Tub Drum Spider Flange & Ball Bearings' },
    { code: 'SUSPENSION_SHOCK_ABSORBER', label: 'Friction Shock Absorber / Damper' },
    { code: 'DOOR_SAFETY_LOCK_SWITCH', label: 'Door Interlock Lock Mechanism' },
    { code: 'DRIVE_V_BELT', label: 'Motor to Drum Drive V-Belt' },
    { code: 'PRESSURE_WATER_LEVEL_SWITCH', label: 'Water Level Pressure Switch & Hose' },
    { code: 'MAIN_CONTROL_TIMER_PCB', label: 'Main Control Board / Inverter Board' },
  ],
  REFRIGERATOR: [
    { code: 'DEFROST_TIMER_HEATER_BIMETAL', label: 'Defrost Heater & Bimetal Assembly' },
    { code: 'COMPRESSOR_PTC_RELAY_OLP', label: 'PTC Starter Relay & Overload Protector' },
    { code: 'EVAPORATOR_AIR_CIRCULATION_FAN', label: 'Evaporator Air Circulation Fan Motor' },
    { code: 'COLD_CONTROL_THERMOSTAT', label: 'Mechanical or Digital Thermostat' },
    { code: 'DOOR_MAGNETIC_GASKET', label: 'Door Perimeter Magnetic Gasket Seal' },
    { code: 'INTERNAL_HEAT_EXCHANGER_LINE', label: 'Internal Copper/Alloy Refrigerant Line' },
  ],
  GEYSER: [
    { code: 'TUBULAR_HEATING_ELEMENT', label: 'Tubular Copper/Incoloy Heating Element' },
    { code: 'STEM_TYPE_THERMOSTAT', label: 'Stem Thermostat' },
    { code: 'THERMAL_CUTOUT_SWITCH', label: 'Safety Over-Temperature Cut-out Switch' },
    { code: 'PRESSURE_RELEASE_SAFETY_VALVE', label: 'Multi-Function Pressure Safety Valve (PRV)' },
    { code: 'MAGNESIUM_ANODE_ROD', label: 'Sacrificial Magnesium Anode Rod' },
  ],
  WATER_PURIFIER: [
    { code: 'RO_MEMBRANE_ELEMENT', label: 'Thin-Film Composite (TFC) RO Membrane' },
    { code: 'SEDIMENT_CARBON_PRE_FILTERS', label: 'Spun Sediment / Activated Carbon Candle' },
    { code: 'DC_BOOSTER_PUMP', label: 'Diaphragm High-Pressure Booster Pump' },
    { code: 'SMPS_POWER_ADAPTER', label: 'Switched-Mode Power Supply (SMPS)' },
    { code: 'AUTO_FLUSH_SOLENOID_VALVE', label: 'Auto Flush / Inlet Solenoid Valve' },
  ],
  MICROWAVE_OVEN: [
    { code: 'MAGNETRON_MICROWAVE_TUBE', label: 'High-Power Magnetron Assembly' },
    { code: 'HIGH_VOLTAGE_CAPACITOR_DIODE', label: 'HV Capacitor & Rectifier Diode' },
    { code: 'DOOR_INTERLOCK_SWITCH', label: 'Primary / Secondary Door Microswitch' },
  ],
  OTHER: [
    { code: 'GENERIC_COMPONENT', label: 'General / Miscellaneous Component' },
  ],
};

/**
 * Domain Ontology Compatibility Validator.
 * Enforces that symptoms, findings, and faulted components belong to the registered
 * domain taxonomy for the specified appliance category.
 */
export function validateTaxonomyCompatibility(
  category: string,
  symptomCodes: string[],
  findingCodes: string[] = [],
  faultComponents: string[] = [],
): { isValid: boolean; errorReason?: string } {
  const allowedSymptoms = new Set([
    ...(APPLIANCE_SYMPTOMS[category]?.map((s) => s.code) || []),
    ...(APPLIANCE_SYMPTOMS.OTHER?.map((s) => s.code) || []),
  ]);

  for (const s of symptomCodes) {
    if (!allowedSymptoms.has(s)) {
      return {
        isValid: false,
        errorReason: `Symptom '${s}' is not compatible with appliance category '${category}'`,
      };
    }
  }

  const allowedFindings = new Set([
    ...(APPLIANCE_FINDINGS[category]?.map((f) => f.code) || []),
    ...(APPLIANCE_FINDINGS.OTHER?.map((f) => f.code) || []),
  ]);

  for (const f of findingCodes) {
    if (!allowedFindings.has(f)) {
      return {
        isValid: false,
        errorReason: `Finding '${f}' is not compatible with appliance category '${category}'`,
      };
    }
  }

  const allowedFaults = new Set([
    ...(APPLIANCE_FAULTS[category]?.map((f) => f.code) || []),
    ...(APPLIANCE_FAULTS.OTHER?.map((f) => f.code) || []),
  ]);

  for (const fault of faultComponents) {
    if (!allowedFaults.has(fault)) {
      return {
        isValid: false,
        errorReason: `Faulted component '${fault}' is not compatible with appliance category '${category}'`,
      };
    }
  }

  return { isValid: true };
}

export const COMMON_ROOT_CAUSES: TaxonomyCatalogItem[] = [
  { code: 'NORMAL_WEAR_AND_TEAR', label: 'Normal Wear & Tear / Aging' },
  { code: 'MAINTENANCE_NEGLECT_DIRT_ACCUMULATION', label: 'Dirt Accumulation / Lack of Service' },
  { code: 'INSTALLATION_WORKMANSHIP_DEFECT', label: 'Improper Installation / Flare Fitting' },
  { code: 'POWER_SURGE_ELECTRICAL_SPIKE', label: 'Voltage Spike / Surge' },
  { code: 'ENVIRONMENTAL_CORROSION', label: 'Corrosive Environment / Rust' },
  { code: 'WATER_QUALITY_HARD_WATER_SCALE', label: 'Hard Water Scaling / Mineral Deposits' },
  { code: 'MANUFACTURING_MATERIAL_DEFECT', label: 'Factory / Material Defect' },
  { code: 'PEST_RODENT_DAMAGE', label: 'Rodent / Pest Damage' },
  { code: 'UNKNOWN_INCONCLUSIVE', label: 'Unknown / Inconclusive' },
];

export const COMMON_RESOLUTIONS: TaxonomyCatalogItem[] = [
  { code: 'PART_REPLACED', label: 'Replaced Defective Spare Part' },
  { code: 'REFRIGERANT_LEAK_FIX_AND_CHARGED', label: 'Leak Repaired + Gas Top-up/Charge' },
  { code: 'REPAIRED_COMPONENT_ON_SITE', label: 'On-site Component Repair / Soldering' },
  { code: 'CLEANED_AND_SERVICED', label: 'Deep Cleaning / Servicing' },
  { code: 'CALIBRATED_ADJUSTED', label: 'Calibrated / Tightened Adjustments' },
  { code: 'CUSTOMER_DECLINED_REPAIR', label: 'Customer Declined Proposed Repair' },
  { code: 'REPAIR_NOT_FEASIBLE_RECOMMEND_REPLACEMENT', label: 'Uneconomical / Recommend Replacement' },
  { code: 'TEMPORARY_STABILIZATION', label: 'Temporary Stabilization' },
];

export interface MeasurementDefinition {
  code: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  step?: number;
}

export const CATEGORY_MEASUREMENTS: Record<string, MeasurementDefinition[]> = {
  AIR_CONDITIONER: [
    { code: 'SUCTION_PRESSURE', label: 'Suction Line Pressure', unit: 'PSI', min: 0, max: 250, step: 1 },
    { code: 'DISCHARGE_PRESSURE', label: 'Discharge Line Pressure', unit: 'PSI', min: 0, max: 500, step: 1 },
    { code: 'COIL_TEMP_DROP', label: 'Coil / Air Temp Drop (Delta T)', unit: '°C', min: 0, max: 35, step: 0.5 },
  ],
  WATER_PURIFIER: [
    { code: 'RAW_WATER_TDS', label: 'Raw Feed Water TDS', unit: 'ppm', min: 0, max: 5000, step: 5 },
    { code: 'PURIFIED_WATER_TDS', label: 'Purified Product Water TDS', unit: 'ppm', min: 0, max: 500, step: 1 },
    { code: 'BOOSTER_PUMP_PRESSURE', label: 'Booster Pump Head Pressure', unit: 'PSI', min: 0, max: 150, step: 1 },
  ],
  WASHING_MACHINE: [
    { code: 'DRAIN_CYCLE_TIME', label: 'Drain Time to Empty Tub', unit: 'sec', min: 0, max: 300, step: 5 },
    { code: 'SPIN_VIBRATION_LEVEL', label: 'Spin Vibration Severity', unit: '1-5 Scale', min: 1, max: 5, step: 1 },
  ],
  REFRIGERATOR: [
    { code: 'FREEZER_CABINET_TEMP', label: 'Freezer Temp', unit: '°C', min: -30, max: 15, step: 0.5 },
    { code: 'FRESH_FOOD_CABINET_TEMP', label: 'Fresh Food Cabinet Temp', unit: '°C', min: 0, max: 25, step: 0.5 },
  ],
  GEYSER: [
    { code: 'OUTLET_WATER_TEMP', label: 'Peak Heated Water Temp', unit: '°C', min: 20, max: 90, step: 1 },
  ],
  MICROWAVE_OVEN: [
    { code: 'WATER_HEAT_DELTA_1MIN', label: 'Water Temp Rise (1 min @ full power)', unit: '°C', min: 0, max: 60, step: 1 },
  ],
};

export interface TaxonomyResponse {
  version: string;
  category: string;
  symptoms: TaxonomyCatalogItem[];
  findings: TaxonomyCatalogItem[];
  faults: TaxonomyCatalogItem[];
  rootCauses: TaxonomyCatalogItem[];
  resolutions: TaxonomyCatalogItem[];
  measurementDefinitions: MeasurementDefinition[];
}

export function getTaxonomyForCategory(category: string): TaxonomyResponse {
  const catKey = category.toString().toUpperCase();
  return {
    version: TAXONOMY_VERSION,
    category: catKey,
    symptoms: APPLIANCE_SYMPTOMS[catKey] || APPLIANCE_SYMPTOMS.OTHER || [],
    findings: APPLIANCE_FINDINGS[catKey] || APPLIANCE_FINDINGS.OTHER || [],
    faults: APPLIANCE_FAULTS[catKey] || APPLIANCE_FAULTS.OTHER || [],
    rootCauses: COMMON_ROOT_CAUSES,
    resolutions: COMMON_RESOLUTIONS,
    measurementDefinitions: CATEGORY_MEASUREMENTS[catKey] || [],
  };
}

