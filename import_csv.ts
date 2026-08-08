import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as fs from 'fs';
import * as path from 'path';

require('dotenv').config();

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

function parseCSVLine(text: string): string[] {
  let ret: string[] = [], keep = false, item = "";
  for(let i = 0; i < text.length; i++) {
    if(text[i] === '"') {
      if(text[i+1] === '"') {
        item += '"';
        i++;
      } else {
        keep = !keep;
      }
    } else if(text[i] === ',' && !keep) {
      ret.push(item);
      item = "";
    } else {
      item += text[i];
    }
  }
  ret.push(item);
  return ret;
}

async function main() {
  const directoryPath = 'C:\\Users\\ronak\\OneDrive\\Desktop\\Service Data';
  const files = fs.readdirSync(directoryPath).filter(file => file.endsWith('.csv'));

  for (const file of files) {
    console.log(`Processing file: ${file}`);
    const filePath = path.join(directoryPath, file);
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    
    // First line is headers
    const headers = parseCSVLine(lines[0]);
    
    for (let i = 1; i < lines.length; i++) {
      const values = parseCSVLine(lines[i]);
      const record: any = {};
      
      headers.forEach((header, index) => {
        record[header] = values[index];
      });

      if (!record.title || !record.categoryId) continue;

      let featuresArray: string[] = [];
      if (record.features && record.features !== '{}') {
        let featuresStr = record.features;
        if (featuresStr.startsWith('{') && featuresStr.endsWith('}')) {
          featuresStr = featuresStr.substring(1, featuresStr.length - 1);
        }
        if (featuresStr.startsWith('"') && featuresStr.endsWith('"')) {
          featuresStr = featuresStr.substring(1, featuresStr.length - 1);
        }
        featuresArray = featuresStr.split('","').map((f: string) => f.replace(/^"|"$/g, ''));
      }

      // Find category by slug
      const category = await prisma.category.findUnique({
        where: { slug: record.categoryId }
      });

      if (!category) {
        console.log(`Category not found: ${record.categoryId} for ${record.title}`);
        continue;
      }

      const data: any = {
        title: record.title,
        description: record.description,
        price: parseFloat(record.price) || 0,
        discountPrice: record.discountPrice ? parseFloat(record.discountPrice) : null,
        rating: record.rating ? parseFloat(record.rating) : 4.8,
        reviewCount: record.reviewCount ? parseInt(record.reviewCount, 10) : 0,
        duration: record.duration,
        image: record.image,
        features: featuresArray,
        categoryId: category.id,
      };

      try {
        const existing = await prisma.service.findFirst({
          where: { title: record.title, categoryId: category.id }
        });
        
        if (existing) {
            await prisma.service.update({
              where: { id: existing.id },
              data
            });
            console.log(`Updated service: ${record.title}`);
        } else {
            await prisma.service.create({
              data
            });
            console.log(`Created service: ${record.title}`);
        }
      } catch (err) {
        console.error(`Failed to process ${record.title}:`, err);
      }
    }
  }
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
