import { describe, it, expect, mock, beforeEach } from 'bun:test'
import { MindwtrClient } from './mindwtr-client'

const mockFetch = mock()
global.fetch = mockFetch as unknown as typeof fetch

describe('MindwtrClient', () => {
  let client: MindwtrClient

  beforeEach(() => {
    mockFetch.mockReset()
    client = new MindwtrClient({
      baseUrl: 'http://localhost:8787',
      authToken: 'test-token',
    })
  })

  describe('createTask', () => {
    it('sends POST with correct body and auth header', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: '1', title: 'Test', status: 'inbox' }),
      })

      const task = await client.createTask({ title: 'Test', status: 'inbox' })

      expect(mockFetch).toHaveBeenCalledWith('http://localhost:8787/v1/tasks', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
          'X-Mindwtr-Source': 'ai-service',
        },
        body: JSON.stringify({ title: 'Test', props: { status: 'inbox' } }),
      })
      expect(task.title).toBe('Test')
    })

    it('throws on non-ok response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () => Promise.resolve('Bad request'),
      })

      await expect(client.createTask({ title: '' })).rejects.toThrow('createTask failed: 400')
    })
  })

  describe('listTasks', () => {
    it('sends GET with query params', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ tasks: [{ id: '1', title: 'Task 1' }] }),
      })

      const tasks = await client.listTasks({ status: 'inbox', limit: 10 })

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:8787/v1/tasks?status=inbox&limit=10',
        expect.objectContaining({ headers: expect.any(Object) })
      )
      expect(tasks).toHaveLength(1)
    })

    it('works with no params', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ tasks: [] }),
      })

      const tasks = await client.listTasks()
      expect(tasks).toHaveLength(0)
    })
  })

  describe('completeTask', () => {
    it('sends POST to complete endpoint', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: '1', status: 'done' }),
      })

      const task = await client.completeTask('1')

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:8787/v1/tasks/1/complete',
        expect.objectContaining({ method: 'POST' })
      )
      expect(task.status).toBe('done')
    })
  })

  describe('healthCheck', () => {
    it('returns true when healthy', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true })
      expect(await client.healthCheck()).toBe(true)
    })

    it('returns false on error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Connection refused'))
      expect(await client.healthCheck()).toBe(false)
    })
  })

  describe('search', () => {
    it('encodes query parameter', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ tasks: [], projects: [] }),
      })

      await client.search('buy milk')

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:8787/v1/search?q=buy%20milk',
        expect.any(Object)
      )
    })
  })

  describe('listProjects', () => {
    it('reads every page, not only the first', async () => {
      const page = (from: number, count: number, total: number) => ({
        ok: true,
        json: () => Promise.resolve({ projects: Array.from({ length: count }, (_, i) => ({ id: `p${from + i}`, title: `P${from + i}` })), total }),
      })
      mockFetch.mockResolvedValueOnce(page(0, 500, 635)).mockResolvedValueOnce(page(500, 135, 635))

      const projects = await client.listProjects()

      expect(projects).toHaveLength(635)
      expect(projects.at(-1)!.id).toBe('p634')
      expect(mockFetch.mock.calls.map((c) => c[0])).toEqual([
        'http://localhost:8787/v1/projects?limit=500&offset=0',
        'http://localhost:8787/v1/projects?limit=500&offset=500',
      ])
    })

    it('still takes a plain array from an older cloud', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([{ id: 'p1', title: 'Acme Dev' }]) })
      expect(await client.listProjects()).toMatchObject([{ id: 'p1', title: 'Acme Dev' }])
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })
})
