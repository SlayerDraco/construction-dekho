import { notFound, redirect } from 'next/navigation'
import { getCurrentUser } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { PageHeader } from '@/components/layout/dashboard-layout'
import { DirectoryView } from '@/components/directory/directory-view'

export const metadata = { title: 'Directory' }

export default async function DirectoryPage({ params }: { params: Promise<{ houseId: string }> }) {
  const { houseId } = await params
  const session = await getCurrentUser()
  if (!session) redirect('/?reset=1')
  const user = await prisma.user.findUnique({ where: { id: session.id } })
  if (!user) redirect('/?reset=1')

  const house = await prisma.house.findUnique({ where: { id: houseId } })
  if (!house) notFound()
  const isOwner = house.ownerId === user.id
  const isMember = await prisma.houseMember.findUnique({ where: { houseId_userId: { houseId, userId: user.id } } })
  if (!isOwner && !isMember && user.role !== 'ADMIN') redirect('/houses')

  // The stage only RANKS suggestions. Every category stays available whatever the stage.
  const stages = await prisma.houseStage.findMany({ where: { houseId }, include: { stage: true }, orderBy: { stage: { displayOrder: 'asc' } } })
  const current = stages.find((s) => s.status === 'IN_PROGRESS') ?? stages.find((s) => s.status === 'NOT_STARTED')

  return (
    <>
      <PageHeader title="Find local businesses" description={`Near ${house.city}${house.pincode ? ` · PIN ${house.pincode}` : ''}`} />
      <div className="mx-auto max-w-5xl px-6 py-6 md:px-8">
        <DirectoryView house={{ id: house.id, city: house.city, pincode: house.pincode, canEdit: isOwner || user.role === 'ADMIN' }} stage={current ? { id: current.stageId, name: current.stage.name } : null} />
      </div>
    </>
  )
}
