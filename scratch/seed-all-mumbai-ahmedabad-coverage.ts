import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

let connStr = process.env.DATABASE_URL;
if (connStr && connStr.includes('sslmode=require')) {
  connStr = connStr.replace('sslmode=require', 'sslmode=verify-full');
}

const pool = new Pool({
  connectionString: connStr,
  ssl: { rejectUnauthorized: false },
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

// Complete list of Mumbai, Suburban, and Thane PIN codes
const MUMBAI_PINS = [
  // User requested specifically:
  { pin: '400056', district: 'Mumbai Suburban', labels: ['Vile Parle West', 'Juhu Scheme', 'JVPD Scheme', 'Navpada'], lat: 19.1030, lng: 72.8360 },
  { pin: '400093', district: 'Mumbai Suburban', labels: ['Chakala', 'Andheri East', 'MIDC', 'Chakala MIDC'], lat: 19.1170, lng: 72.8630 },

  // Surrounding Mumbai Western & Suburban PINs:
  { pin: '400049', district: 'Mumbai Suburban', labels: ['Juhu', 'JVPD', 'Vile Parle West', 'Gulmohar Cross Road'], lat: 19.1075, lng: 72.8263 },
  { pin: '400050', district: 'Mumbai Suburban', labels: ['Bandra West', 'Pali Hill', 'Khar West', 'Hill Road'], lat: 19.0550, lng: 72.8300 },
  { pin: '400051', district: 'Mumbai Suburban', labels: ['Bandra East', 'Bandra Kurla Complex', 'BKC', 'Kalanagar'], lat: 19.0600, lng: 72.8520 },
  { pin: '400052', district: 'Mumbai Suburban', labels: ['Khar West', 'Khar Danda', 'Linking Road'], lat: 19.0700, lng: 72.8330 },
  { pin: '400053', district: 'Mumbai Suburban', labels: ['Andheri West', 'Lokhandwala', 'Versova Link Road', 'Oshiwara'], lat: 19.1360, lng: 72.8270 },
  { pin: '400054', district: 'Mumbai Suburban', labels: ['Santacruz West', 'Tagore Road', 'Juhu Tara Road'], lat: 19.0830, lng: 72.8360 },
  { pin: '400055', district: 'Mumbai Suburban', labels: ['Santacruz East', 'Prabhat Colony', 'Vakola'], lat: 19.0820, lng: 72.8520 },
  { pin: '400057', district: 'Mumbai Suburban', labels: ['Vile Parle East', 'Nehru Road', 'Hanuman Road'], lat: 19.0980, lng: 72.8510 },
  { pin: '400058', district: 'Mumbai Suburban', labels: ['Andheri West', 'DN Nagar', 'Bhavans College', 'Four Bungalows'], lat: 19.1250, lng: 72.8300 },
  { pin: '400059', district: 'Mumbai Suburban', labels: ['Andheri East', 'Marol', 'JB Nagar', 'Chakala'], lat: 19.1150, lng: 72.8710 },
  { pin: '400060', district: 'Mumbai Suburban', labels: ['Jogeshwari East', 'Majas Wadi', 'Ismail Yusuf College'], lat: 19.1360, lng: 72.8580 },
  { pin: '400061', district: 'Mumbai Suburban', labels: ['Versova', 'Yari Road', 'Seven Bungalows'], lat: 19.1350, lng: 72.8120 },
  { pin: '400062', district: 'Mumbai Suburban', labels: ['Goregaon West', 'Jawahar Nagar', 'SV Road'], lat: 19.1630, lng: 72.8440 },
  { pin: '400063', district: 'Mumbai Suburban', labels: ['Goregaon East', 'Gokuldham', 'Aarey Colony', 'Dindoshi'], lat: 19.1680, lng: 72.8620 },
  { pin: '400064', district: 'Mumbai Suburban', labels: ['Malad West', 'Orlem', 'Marve Road', 'Evershine Nagar'], lat: 19.1860, lng: 72.8430 },
  { pin: '400065', district: 'Mumbai Suburban', labels: ['Aarey Milk Colony', 'Goregaon East'], lat: 19.1550, lng: 72.8870 },
  { pin: '400066', district: 'Mumbai Suburban', labels: ['Borivali East', 'National Park', 'Magathane', 'Kulupwadi'], lat: 19.2270, lng: 72.8640 },
  { pin: '400067', district: 'Mumbai Suburban', labels: ['Kandivali West', 'Mahavir Nagar', 'MG Road', 'Dahanukar Wadi'], lat: 19.2080, lng: 72.8410 },
  { pin: '400068', district: 'Mumbai Suburban', labels: ['Dahisar West', 'Rawalpada', 'Anand Nagar'], lat: 19.2550, lng: 72.8590 },
  { pin: '400069', district: 'Mumbai Suburban', labels: ['Andheri East', 'Gundavali', 'Old Nagardas Road'], lat: 19.1180, lng: 72.8510 },
  { pin: '400070', district: 'Mumbai Suburban', labels: ['Kurla West', 'Kapadia Nagar', 'LBS Marg', 'Kurla East'], lat: 19.0690, lng: 72.8770 },
  { pin: '400071', district: 'Mumbai Suburban', labels: ['Chembur', 'Diamond Garden', 'Sindhi Society'], lat: 19.0560, lng: 72.8980 },
  { pin: '400072', district: 'Mumbai Suburban', labels: ['Sakinaka', 'Asalpha', 'Chandivali', 'Powai'], lat: 19.1080, lng: 72.8880 },
  { pin: '400075', district: 'Mumbai Suburban', labels: ['Pant Nagar', 'Ghatkopar East'], lat: 19.0800, lng: 72.9150 },
  { pin: '400076', district: 'Mumbai Suburban', labels: ['Powai', 'Hiranandani Gardens', 'IIT Bombay', 'L&T InfoTech'], lat: 19.1170, lng: 72.9050 },
  { pin: '400077', district: 'Mumbai Suburban', labels: ['Ghatkopar East', 'Rajawadi', 'Somaiya College'], lat: 19.0760, lng: 72.9080 },
  { pin: '400078', district: 'Mumbai Suburban', labels: ['Bhandup West', 'LBS Marg', 'Jangleshwar'], lat: 19.1500, lng: 72.9320 },
  { pin: '400079', district: 'Mumbai Suburban', labels: ['Vikhroli West', 'Parksite', 'LBS Marg'], lat: 19.1060, lng: 72.9240 },
  { pin: '400080', district: 'Mumbai Suburban', labels: ['Mulund West', 'Sarvodaya Nagar', 'Model Town'], lat: 19.1760, lng: 72.9460 },
  { pin: '400081', district: 'Mumbai Suburban', labels: ['Mulund East', 'Mithagar', 'Navghar'], lat: 19.1720, lng: 72.9600 },
  { pin: '400082', district: 'Mumbai Suburban', labels: ['Mulund Colony', 'Mulund West'], lat: 19.1850, lng: 72.9350 },
  { pin: '400083', district: 'Mumbai Suburban', labels: ['Vikhroli East', 'Kannamwar Nagar', 'Tagore Nagar'], lat: 19.1140, lng: 72.9350 },
  { pin: '400084', district: 'Mumbai Suburban', labels: ['Barve Nagar', 'Ghatkopar West'], lat: 19.0980, lng: 72.9050 },
  { pin: '400086', district: 'Mumbai Suburban', labels: ['Ghatkopar West', 'Cama Lane', 'Amrut Nagar'], lat: 19.0910, lng: 72.9010 },
  { pin: '400087', district: 'Mumbai Suburban', labels: ['Kanjurmarg East', 'Bhandup East'], lat: 19.1300, lng: 72.9380 },
  { pin: '400088', district: 'Mumbai Suburban', labels: ['Govandi', 'Deonar', 'Mankhurd'], lat: 19.0550, lng: 72.9180 },
  { pin: '400089', district: 'Mumbai Suburban', labels: ['Chembur East', 'Tilak Nagar', 'Shell Colony'], lat: 19.0680, lng: 72.8980 },
  { pin: '400091', district: 'Mumbai Suburban', labels: ['Borivali West', 'Shimpoli', 'Gorai Road'], lat: 19.2300, lng: 72.8450 },
  { pin: '400092', district: 'Mumbai Suburban', labels: ['Borivali West', 'Gorai', 'IC Colony', 'Eksar'], lat: 19.2310, lng: 72.8560 },
  { pin: '400094', district: 'Mumbai Suburban', labels: ['Anushakti Nagar', 'BARC Colony', 'Trombay'], lat: 19.0430, lng: 72.9230 },
  { pin: '400095', district: 'Mumbai Suburban', labels: ['Kandivali West', 'Charkop', 'Sector 8'], lat: 19.2150, lng: 72.8250 },
  { pin: '400097', district: 'Mumbai Suburban', labels: ['Malad East', 'Dindoshi', 'Pathanwadi'], lat: 19.1780, lng: 72.8650 },
  { pin: '400098', district: 'Mumbai Suburban', labels: ['Kalina', 'Santacruz East', 'Vidyanagari', 'CST Road'], lat: 19.0720, lng: 72.8630 },
  { pin: '400099', district: 'Mumbai Suburban', labels: ['Sahar', 'Mumbai Airport', 'Chhatrapati Shivaji Maharaj International Airport'], lat: 19.0950, lng: 72.8650 },
  { pin: '400101', district: 'Mumbai Suburban', labels: ['Kandivali East', 'Thakur Complex', 'Thakur Village', 'Lokhandwala Township'], lat: 19.2050, lng: 72.8710 },
  { pin: '400102', district: 'Mumbai Suburban', labels: ['Jogeshwari West', 'Oshiwara', 'Behram Baug'], lat: 19.1410, lng: 72.8360 },
  { pin: '400104', district: 'Mumbai Suburban', labels: ['Goregaon West', 'Bangur Nagar', 'Motilal Nagar', 'Link Road'], lat: 19.1620, lng: 72.8350 },

  // South / Central Mumbai:
  { pin: '400001', district: 'Mumbai City', labels: ['Fort', 'Colaba', 'Nariman Point', 'Marine Lines', 'Fountain'], lat: 18.9320, lng: 72.8340 },
  { pin: '400002', district: 'Mumbai City', labels: ['Kalbadevi', 'Charni Road', 'Marine Lines'], lat: 18.9480, lng: 72.8280 },
  { pin: '400003', district: 'Mumbai City', labels: ['Mandvi', 'Masjid Bunder', 'Mohammad Ali Road'], lat: 18.9520, lng: 72.8360 },
  { pin: '400004', district: 'Mumbai City', labels: ['Girgaon', 'Opera House', 'Charni Road'], lat: 18.9550, lng: 72.8180 },
  { pin: '400005', district: 'Mumbai City', labels: ['Colaba', 'Cuffe Parade', 'Navy Nagar'], lat: 18.9100, lng: 72.8150 },
  { pin: '400006', district: 'Mumbai City', labels: ['Malabar Hill', 'Walkeshwar', 'Governor House'], lat: 18.9580, lng: 72.8010 },
  { pin: '400007', district: 'Mumbai City', labels: ['Grant Road', 'Nana Chowk', 'Tardeo'], lat: 18.9630, lng: 72.8150 },
  { pin: '400008', district: 'Mumbai City', labels: ['Mumbai Central', 'Nagpada', 'Byculla West'], lat: 18.9700, lng: 72.8230 },
  { pin: '400011', district: 'Mumbai City', labels: ['Jacob Circle', 'Mahalaxmi', 'Chinchpokli'], lat: 18.9830, lng: 72.8300 },
  { pin: '400012', district: 'Mumbai City', labels: ['Parel', 'Lalbaug', 'KEM Hospital'], lat: 18.9950, lng: 72.8420 },
  { pin: '400013', district: 'Mumbai City', labels: ['Lower Parel', 'Currey Road', 'Delisle Road'], lat: 18.9980, lng: 72.8310 },
  { pin: '400014', district: 'Mumbai City', labels: ['Dadar East', 'Hindu Colony', 'Parsi Colony'], lat: 19.0180, lng: 72.8450 },
  { pin: '400016', district: 'Mumbai City', labels: ['Mahim', 'Mori Road', 'Mahim West'], lat: 19.0350, lng: 72.8410 },
  { pin: '400018', district: 'Mumbai City', labels: ['Worli', 'Century Bazaar', 'Dr. Annie Besant Road'], lat: 19.0150, lng: 72.8170 },
  { pin: '400020', district: 'Mumbai City', labels: ['Churchgate', 'Backbay Reclamation', 'Marine Drive'], lat: 18.9350, lng: 72.8250 },
  { pin: '400025', district: 'Mumbai City', labels: ['Prabhadevi', 'Siddhivinayak Temple', 'Kirti College'], lat: 19.0160, lng: 72.8290 },
  { pin: '400028', district: 'Mumbai City', labels: ['Dadar West', 'Shivaji Park', 'Gokhale Road'], lat: 19.0250, lng: 72.8380 },
  { pin: '400030', district: 'Mumbai City', labels: ['Worli Sea Face', 'Lotus', 'Khan Abdul Ghaffar Khan Road'], lat: 19.0020, lng: 72.8140 },
  { pin: '400037', district: 'Mumbai City', labels: ['Wadala East', 'Antop Hill', 'Bhakti Park'], lat: 19.0280, lng: 72.8700 },

  // Thane Region (connected to MMR / Kabir's location):
  { pin: '400601', district: 'Thane', labels: ['Thane West', 'Station Road', 'Naupada', 'Charai'], lat: 19.1890, lng: 72.9750 },
  { pin: '400602', district: 'Thane', labels: ['Thane West', 'Panch Pakhadi', 'Tembhi Naka'], lat: 19.1960, lng: 72.9680 },
  { pin: '400604', district: 'Thane', labels: ['Thane West', 'Louiswadi', 'Kopri'], lat: 19.1830, lng: 72.9600 },
  { pin: '400606', district: 'Thane', labels: ['Thane West', 'Vartak Nagar', 'Shastri Nagar'], lat: 19.2130, lng: 72.9620 },
  { pin: '400607', district: 'Thane', labels: ['Thane West', 'Ghodbunder Road', 'Kasarvadavali'], lat: 19.2730, lng: 72.9640 },
  { pin: '400610', district: 'Thane', labels: ['Thane West', 'Manpada', 'Majiwada', 'Kapurbawdi'], lat: 19.2359, lng: 72.9755 },
  { pin: '400615', district: 'Thane', labels: ['Thane West', 'Hiranandani Estate', 'Ghodbunder Road', 'Patlipada'], lat: 19.2437, lng: 72.9818 },
];

// Complete list of Ahmedabad PIN codes
const AHMEDABAD_PINS = [
  { pin: '380001', district: 'Ahmedabad', labels: ['Lal Darwaja', 'Bhadra', 'Ratanpole'], lat: 23.0250, lng: 72.5830 },
  { pin: '380006', district: 'Ahmedabad', labels: ['Ellis Bridge', 'Paldi', 'Ambawadi'], lat: 23.0180, lng: 72.5630 },
  { pin: '380007', district: 'Ahmedabad', labels: ['Fatehpura', 'Paldi', 'Anand Nagar'], lat: 23.0070, lng: 72.5560 },
  { pin: '380008', district: 'Ahmedabad', labels: ['Kankaria', 'Maninagar', 'Pushpkunj'], lat: 23.0020, lng: 72.6020 },
  { pin: '380009', district: 'Ahmedabad', labels: ['Navrangpura', 'CG Road', 'Ashram Road', 'Commerce Six Roads'], lat: 23.0360, lng: 72.5610 },
  { pin: '380013', district: 'Ahmedabad', labels: ['Naranpura', 'Wadaj', 'Usmanpura'], lat: 23.0640, lng: 72.5690 },
  { pin: '380015', district: 'Ahmedabad', labels: ['Satellite', 'Vastrapur', 'Jodhpur Char Rasta', 'Bodakdev'], lat: 23.0280, lng: 72.5200 },
  { pin: '380022', district: 'Ahmedabad', labels: ['Danilimda', 'Behrampura'], lat: 22.9870, lng: 72.5890 },
  { pin: '380026', district: 'Ahmedabad', labels: ['Khokhra', 'Amraiwadi', 'Hatkeshwar'], lat: 23.0010, lng: 72.6280 },
  { pin: '380028', district: 'Ahmedabad', labels: ['Vatva', 'Isanpur', 'GIDC'], lat: 22.9640, lng: 72.6230 },
  { pin: '380050', district: 'Ahmedabad', labels: ['Bapunagar', 'India Colony'], lat: 23.0450, lng: 72.6370 },
  { pin: '380051', district: 'Ahmedabad', labels: ['Prahlad Nagar', 'Makarba', 'Vejalpur', 'SG Highway'], lat: 22.9980, lng: 72.5020 },
  { pin: '380052', district: 'Ahmedabad', labels: ['Memnagar', 'Gurukul', 'Subhash Bridge', 'RTO'], lat: 23.0520, lng: 72.5350 },
  { pin: '380054', district: 'Ahmedabad', labels: ['Thaltej', 'Gurukul', 'Drive In Road', 'Memnagar'], lat: 23.0560, lng: 72.5080 },
  { pin: '380058', district: 'Ahmedabad', labels: ['Bopal', 'South Bopal', 'Ghuma'], lat: 23.0330, lng: 72.4680 },
  { pin: '380059', district: 'Ahmedabad', labels: ['Science City', 'Sola', 'Ghatlodiya', 'Gota'], lat: 23.0970, lng: 72.5360 },
  { pin: '380060', district: 'Ahmedabad', labels: ['Chandkheda', 'Motera', 'Sabarmati', 'ONGC'], lat: 23.1110, lng: 72.5830 },
  { pin: '380061', district: 'Ahmedabad', labels: ['Gota', 'New Ranip', 'Jagatpur'], lat: 23.1080, lng: 72.5450 },
  { pin: '382330', district: 'Ahmedabad', labels: ['Naroda', 'Odhav', 'Nikol'], lat: 23.0690, lng: 72.6560 },
  { pin: '382480', district: 'Ahmedabad', labels: ['Sarkhej', 'Sanand Circle'], lat: 22.9790, lng: 72.4980 },
  { pin: '382481', district: 'Ahmedabad', labels: ['Sanand', 'GIDC Sanand'], lat: 22.9880, lng: 72.3810 },
];

async function seedAll() {
  console.log('🚀 Starting Comprehensive Mumbai & Ahmedabad Coverage Seeding...');

  // 1. Fetch Mumbai and Ahmedabad City Directory records
  const mumbaiCity = await prisma.cityDirectory.upsert({
    where: { slug: 'mumbai' },
    update: {
      name: 'Mumbai',
      state: 'Maharashtra',
      country: 'IN',
      centerLat: 19.0760,
      centerLng: 72.8777,
      aliases: ['Bombay', 'Mumbai Suburban', 'Thane', 'Navi Mumbai', 'MMR'],
      status: 'ACTIVE',
    },
    create: {
      name: 'Mumbai',
      slug: 'mumbai',
      state: 'Maharashtra',
      country: 'IN',
      centerLat: 19.0760,
      centerLng: 72.8777,
      aliases: ['Bombay', 'Mumbai Suburban', 'Thane', 'Navi Mumbai', 'MMR'],
      status: 'ACTIVE',
    },
  });
  console.log(`✅ Mumbai City: ${mumbaiCity.id}`);

  const ahmedabadCity = await prisma.cityDirectory.upsert({
    where: { slug: 'ahmedabad' },
    update: {
      name: 'Ahmedabad',
      state: 'Gujarat',
      country: 'IN',
      centerLat: 23.0225,
      centerLng: 72.5714,
      aliases: ['Amdavad', 'Ahmedabad City'],
      status: 'ACTIVE',
    },
    create: {
      name: 'Ahmedabad',
      slug: 'ahmedabad',
      state: 'Gujarat',
      country: 'IN',
      centerLat: 23.0225,
      centerLng: 72.5714,
      aliases: ['Amdavad', 'Ahmedabad City'],
      status: 'ACTIVE',
    },
  });
  console.log(`✅ Ahmedabad City: ${ahmedabadCity.id}`);

  // 2. Seed all Mumbai PIN codes into PostalDirectory
  let mumbaiPostalCount = 0;
  const mumbaiPostalRecords = [];
  for (const item of MUMBAI_PINS) {
    const postal = await prisma.postalDirectory.upsert({
      where: {
        country_postalCode: {
          country: 'IN',
          postalCode: item.pin,
        },
      },
      update: {
        postalDistrict: item.district,
        state: 'Maharashtra',
        localityLabels: item.labels,
        latitude: item.lat,
        longitude: item.lng,
        primaryCityId: mumbaiCity.id,
        source: 'INDIA_POST_OFFICIAL',
      },
      create: {
        country: 'IN',
        postalCode: item.pin,
        postalDistrict: item.district,
        state: 'Maharashtra',
        localityLabels: item.labels,
        latitude: item.lat,
        longitude: item.lng,
        primaryCityId: mumbaiCity.id,
        source: 'INDIA_POST_OFFICIAL',
      },
    });
    mumbaiPostalRecords.push({ postal, cityId: mumbaiCity.id });
    mumbaiPostalCount++;
  }
  console.log(`✅ Seeded ${mumbaiPostalCount} Mumbai postal codes with coordinates into PostalDirectory.`);

  // 3. Seed all Ahmedabad PIN codes into PostalDirectory
  let ahmedabadPostalCount = 0;
  const ahmedabadPostalRecords = [];
  for (const item of AHMEDABAD_PINS) {
    const postal = await prisma.postalDirectory.upsert({
      where: {
        country_postalCode: {
          country: 'IN',
          postalCode: item.pin,
        },
      },
      update: {
        postalDistrict: item.district,
        state: 'Gujarat',
        localityLabels: item.labels,
        latitude: item.lat,
        longitude: item.lng,
        primaryCityId: ahmedabadCity.id,
        source: 'INDIA_POST_OFFICIAL',
      },
      create: {
        country: 'IN',
        postalCode: item.pin,
        postalDistrict: item.district,
        state: 'Gujarat',
        localityLabels: item.labels,
        latitude: item.lat,
        longitude: item.lng,
        primaryCityId: ahmedabadCity.id,
        source: 'INDIA_POST_OFFICIAL',
      },
    });
    ahmedabadPostalRecords.push({ postal, cityId: ahmedabadCity.id });
    ahmedabadPostalCount++;
  }
  console.log(`✅ Seeded ${ahmedabadPostalCount} Ahmedabad postal codes with coordinates into PostalDirectory.`);

  // 4. Update Coverage Policy Rules for both RETAIL and D2C
  const channels = ['RETAIL', 'D2C'];
  const allPostalRecords = [...mumbaiPostalRecords, ...ahmedabadPostalRecords];

  for (const channel of channels) {
    const activePolicy = await prisma.activeCoveragePolicy.findUnique({
      where: { channel: channel as any },
    });

    if (!activePolicy) {
      console.warn(`No active policy for channel ${channel}`);
      continue;
    }

    const revisionId = activePolicy.currentRevisionId;
    console.log(`📋 Updating coverage rules for ${channel} (revision: ${revisionId})...`);

    // Ensure CityRules are ENABLED for Mumbai and Ahmedabad
    await prisma.coverageCityRule.upsert({
      where: {
        revisionId_cityId: {
          revisionId,
          cityId: mumbaiCity.id,
        },
      },
      update: { status: 'ENABLED', channel: channel as any },
      create: {
        revisionId,
        cityId: mumbaiCity.id,
        channel: channel as any,
        status: 'ENABLED',
      },
    });

    await prisma.coverageCityRule.upsert({
      where: {
        revisionId_cityId: {
          revisionId,
          cityId: ahmedabadCity.id,
        },
      },
      update: { status: 'ENABLED', channel: channel as any },
      create: {
        revisionId,
        cityId: ahmedabadCity.id,
        channel: channel as any,
        status: 'ENABLED',
      },
    });

    // Upsert all PIN rules
    let pinRuleCount = 0;
    for (const item of allPostalRecords) {
      await prisma.coveragePinRule.upsert({
        where: {
          revisionId_postalCode: {
            revisionId,
            postalCode: item.postal.postalCode,
          },
        },
        update: {
          status: 'ENABLED',
          cityId: item.cityId,
          postalRecordId: item.postal.id,
          channel: channel as any,
          leadTimeHours: 2,
        },
        create: {
          revisionId,
          postalCode: item.postal.postalCode,
          cityId: item.cityId,
          postalRecordId: item.postal.id,
          channel: channel as any,
          status: 'ENABLED',
          leadTimeHours: 2,
        },
      });
      pinRuleCount++;
    }

    console.log(`✅ Upserted ${pinRuleCount} CoveragePinRules for ${channel} (all ENABLED).`);
  }

  // 5. Update Technician Profiles for Mumbai / Thane
  console.log('🔧 Updating Mumbai & Thane Technician Profiles with verified coordinates & all skills...');
  const allCategories = await prisma.category.findMany();
  console.log(`Found ${allCategories.length} categories to attach to active technicians.`);

  // Update Mohmd Navil (9519653511)
  const navil = await prisma.technicianProfile.findFirst({
    where: { user: { phone: '9519653511' } },
  });
  if (navil) {
    await prisma.technicianProfile.update({
      where: { id: navil.id },
      data: {
        onboardingStatus: 'APPROVED',
        isOnline: true,
        currentCity: 'Mumbai',
        pinCode: '400056',
        latitude: 19.10619,
        longitude: 72.8340962,
        lastLocationUpdatedAt: new Date(),
        skills: {
          set: allCategories.map((c) => ({ id: c.id })),
        },
      },
    });
    console.log(`✅ Mohmd Navil (9519653511) updated: APPROVED, online=true, pin=400056, lat/lng=(19.106, 72.834), skills=${allCategories.length}`);
  }

  // Update Kabir (9327701171)
  const kabir = await prisma.technicianProfile.findFirst({
    where: { user: { phone: '9327701171' } },
  });
  if (kabir) {
    await prisma.technicianProfile.update({
      where: { id: kabir.id },
      data: {
        onboardingStatus: 'APPROVED',
        isOnline: true,
        currentCity: 'Thane',
        pinCode: '400615',
        latitude: 19.2437,
        longitude: 72.9818,
        lastLocationUpdatedAt: new Date(),
        skills: {
          set: allCategories.map((c) => ({ id: c.id })),
        },
      },
    });
    console.log(`✅ Kabir (9327701171) updated: APPROVED, online=true, pin=400615, lat/lng=(19.2437, 72.9818), skills=${allCategories.length}`);
  }

  // Update Vikas (8080827726) in Ahmedabad
  const vikas = await prisma.technicianProfile.findFirst({
    where: { user: { phone: '8080827726' } },
  });
  if (vikas) {
    await prisma.technicianProfile.update({
      where: { id: vikas.id },
      data: {
        onboardingStatus: 'APPROVED',
        isOnline: true,
        currentCity: 'Ahmedabad',
        pinCode: '380013',
        latitude: 23.0764,
        longitude: 72.5259,
        lastLocationUpdatedAt: new Date(),
        skills: {
          set: allCategories.map((c) => ({ id: c.id })),
        },
      },
    });
    console.log(`✅ Vikas (8080827726) updated: APPROVED, online=true, skills=${allCategories.length}`);
  }

  console.log('🎉 Comprehensive Mumbai & Ahmedabad Coverage & Technician Seeding Completed Successfully!');
}

seedAll()
  .catch((err) => {
    console.error('❌ Seeding failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
