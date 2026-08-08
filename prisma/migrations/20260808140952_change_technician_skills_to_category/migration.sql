-- DropForeignKey
ALTER TABLE "_TechnicianSkills" DROP CONSTRAINT "_TechnicianSkills_A_fkey";

-- AddForeignKey
ALTER TABLE "_TechnicianSkills" ADD CONSTRAINT "_TechnicianSkills_A_fkey" FOREIGN KEY ("A") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
