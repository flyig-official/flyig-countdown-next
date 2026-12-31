import { FlyigLogo } from "@/components/FlyigLogo";
import { FoundingExperience } from "@/components/FoundingExperience";
import { SkyBackdrop } from "@/components/SkyBackdrop";

export default function HomePage() {
  return (
    <>
      <SkyBackdrop />
      <FlyigLogo />
      <main className="relative z-[1] h-svh w-full overflow-hidden">
        <FoundingExperience />
      </main>
    </>
  );
}
