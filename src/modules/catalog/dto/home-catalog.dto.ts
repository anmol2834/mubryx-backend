export class HomeCategoryDto {
  id!: string;
  name!: string;
  title!: string;
  slug!: string;
  icon?: string | null;
  image?: string | null;
  displayOrder!: number;
  isActive!: boolean;
  placement!: string;
  bgColor?: string | null;
  iconBg?: string | null;
  iconColor?: string | null;
}

export class HomeCatalogResponseDto {
  categories!: HomeCategoryDto[];
}
