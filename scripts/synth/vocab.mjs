// Curated vocabulary for the synthetic staging generator.
//
// Names are common given names and family names per language. Clinical lists
// are the only clinical values the generator can emit.
//
// STATUS: the clinical lists below have NOT yet been signed off by a clinical
// reviewer. Changing them requires that review (see docs/synth-dataset.md).

export const NAMES = {
  en: {
    given: ["David", "Grace", "Samuel", "Joy", "Daniel", "Esther", "Peter", "Mercy"],
    family: ["Johnson", "Williams", "Brown", "Taylor", "Clarke", "Davies"],
  },
  ha: {
    given: ["Aminu", "Hauwa", "Ibrahim", "Zainab", "Musa", "Fatima", "Abubakar", "Halima", "Yusuf", "Maryam"],
    family: ["Abdullahi", "Bello", "Danjuma", "Garba", "Haruna", "Sani", "Usman", "Yakubu"],
  },
  yo: {
    given: ["Adebayo", "Oluwaseun", "Ifeoluwa", "Temitope", "Bukola", "Olumide", "Funmilayo", "Tunde", "Yetunde", "Kehinde"],
    family: ["Adeyemi", "Ogunleye", "Balogun", "Adeniyi", "Olaniyan", "Ajayi", "Fashola", "Akinola"],
  },
  ig: {
    given: ["Chinedu", "Ngozi", "Chukwuma", "Adaeze", "Emeka", "Ifeoma", "Obinna", "Chioma"],
    family: ["Okonkwo", "Eze", "Nwosu", "Okeke", "Obi", "Ibe"],
  },
};

export const ALLERGIES = [
  "Penicillin",
  "Sulfonamides",
  "Aspirin",
  "Ibuprofen",
  "Peanuts",
  "Shellfish",
  "Latex",
  "Eggs",
];

export const MEDICATIONS = [
  "Metformin",
  "Amlodipine",
  "Lisinopril",
  "Salbutamol",
  "Folic acid",
];

export const CHRONIC_CONDITIONS = [
  "Asthma",
  "Hypertension",
  "Type 2 diabetes",
  "Sickle cell disease",
  "Epilepsy",
  "Chronic kidney disease",
];

export const CONTACT_RELATIONSHIPS = ["spouse", "parent", "sibling", "child", "friend"];
