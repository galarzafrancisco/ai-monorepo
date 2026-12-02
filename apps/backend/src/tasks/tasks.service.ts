import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository, In, SelectQueryBuilder } from 'typeorm';
import { TaskEntity } from './task.entity';
import { TaskStatus } from './enums';
import { CommentEntity } from './comment.entity';
import { ArtefactEntity } from './artefact.entity';
import { InputRequestEntity } from './input-request.entity';
import { ActorEntity } from '../identity-provider/actor.entity';
import {
  CreateTaskInput,
  CreateTaskInThreadInput,
  UpdateTaskInput,
  AssignTaskInput,
  ChangeStatusInput,
  CreateCommentInput,
  CreateArtefactInput,
  ListTasksInput,
  AddTagInput,
  CreateInputRequestInput,
  AnswerInputRequestInput,
  TaskResult,
  CommentResult,
  ArtefactResult,
  ListTasksResult,
  TagResult,
  ActorResult,
  InputRequestResult,
  SearchTasksInput,
  TaskSearchResult,
} from './dto/service/tasks.service.types';
import {
  TaskNotFoundError,
  InvalidStatusTransitionError,
  CommentRequiredError,
  ActorNotFoundError,
  TaskIsThreadParentError,
  InputRequestNotFoundError,
  InputRequestSelfAssignmentError,
} from './errors/tasks.errors';
import {
  TaskCreatedEvent,
  TaskUpdatedEvent,
  TaskAssignedEvent,
  TaskDeletedEvent,
  CommentAddedEvent,
  ArtefactAddedEvent,
  TaskStatusChangedEvent,
  InputRequestAnsweredEvent,
} from './events/tasks.events';
import { MetaService } from '../meta/meta.service';
import { ProjectAutoTagsService } from '../meta/project-auto-tags.service';
import { isSystemTagName } from '../meta/system-tags';
import { TagEntity } from '../meta/tag.entity';
import { ActorService } from 'src/identity-provider/actor.service';
import { IndexSearchService } from '../search/index/index-search.service';
import { SearchResultType } from '../search/enums';
import { AgentRunsService } from '../agent-runs/agent-runs.service';
import { ThreadsService } from '../threads/threads.service';
import { ParentTaskThreadAlreadyExistsError } from '../threads/errors/threads.errors';
import { ActiveExecutionContextResolverService } from '../executions/active/active-execution-context-resolver.service';
import { WorkspacesService } from '../workspaces/workspaces.service';

@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);

  constructor(
    @InjectRepository(TaskEntity)
    private readonly taskRepository: Repository<TaskEntity>,
    @InjectRepository(CommentEntity)
    private readonly commentRepository: Repository<CommentEntity>,
    @InjectRepository(ArtefactEntity)
    private readonly artefactRepository: Repository<ArtefactEntity>,
    @InjectRepository(InputRequestEntity)
    private readonly inputRequestRepository: Repository<InputRequestEntity>,
    @InjectRepository(ActorEntity)
    private readonly actorRepository: Repository<ActorEntity>,
    private readonly actorService: ActorService,
    private readonly metaService: MetaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly indexSearchService: IndexSearchService,
    private readonly agentRunsService: AgentRunsService,
    private readonly threadsService: ThreadsService,
    private readonly executionContextResolver: ActiveExecutionContextResolverService,
    private readonly projectAutoTags: ProjectAutoTagsService,
    private readonly workspacesService: WorkspacesService,
  ) {}

  /**
   * Checks that every id is a task of this workspace (a task elsewhere is
   * reported as not found, like any other missing one).
   *
   * @throws {TaskNotFoundError} naming the first missing id.
   */
  async assertTasksInWorkspace(workspaceId: string, taskIds: string[]): Promise<void> {
    const unique = [...new Set(taskIds)];
    if (unique.length === 0) return;
    const found = await this.taskRepository.findBy({ workspaceId, id: In(unique) });
    throwIfMissing(unique, found);
  }

  async createTask(
    workspaceId: string,
    input: CreateTaskInput,
  ): Promise<TaskResult> {
    this.logger.log({
      message: 'Creating task',
      name: input.name,
      assigneeActorId: input.assigneeActorId,
      sessionId: input.sessionId,
    });

    // Look up actor IDs from slugs
    let assigneeActorId: string | null = null;

    if (input.assigneeActorId) {
      const assigneeActor = await this.findAssignableActor(
        workspaceId,
        input.assigneeActorId,
      );
      if (!assigneeActor) {
        throw new ActorNotFoundError(input.assigneeActorId);
      }
      assigneeActorId = assigneeActor.id;
    }

    // createdBy is required - look up the actor first by id then slug
    const createdByActor = await this.actorService.getActorByIdOrSlug(
      workspaceId,
      input.createdByActorId,
    );
    if (!createdByActor) {
      throw new Error(`Creator actor not found: ${input.createdByActorId}`);
    }
    const createdByActorId = createdByActor.id;

    // Resolve dependencies before the first write, so a dependency that is
    // missing (or in another workspace) leaves nothing behind.
    let dependencyTasks: TaskEntity[] = [];
    if (input.dependsOnIds && input.dependsOnIds.length > 0) {
      dependencyTasks = await this.taskRepository.findBy({
        workspaceId,
        id: In(input.dependsOnIds),
      });
      throwIfMissing(input.dependsOnIds, dependencyTasks);
    }

    const task = this.taskRepository.create({
      workspaceId,
      name: input.name,
      description: input.description,
      assigneeActorId,
      sessionId: input.sessionId ?? null,
      status: TaskStatus.NOT_STARTED,
      createdByActorId,
    });

    const savedTask = await this.taskRepository.save(task);

    // Handle tags if provided
    if (input.tagNames && input.tagNames.length > 0) {
      const tags = await this.metaService.findOrCreateTagEntities(
        workspaceId,
        input.tagNames,
      );
      savedTask.tags = tags;
      await this.taskRepository.save(savedTask);

      // Increment usage tracking for all tags
      await this.metaService.incrementTagsUsage(
        workspaceId,
        tags.map((t) => t.id),
      );
    }
    if (dependencyTasks.length > 0) {
      savedTask.dependsOn = dependencyTasks;
      await this.taskRepository.save(savedTask);
    }
    await this.projectAutoTags.syncTask(
      savedTask.id,
      savedTask.tags
        ?.filter((tag) => tag.name.startsWith('project:'))
        .map((tag) => tag.id) ?? [],
    );

    // Reload with relations
    const taskWithRelations = await this.taskRepository.findOne({
      where: { workspaceId, id: savedTask.id },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });

    if (!taskWithRelations) {
      throw new TaskNotFoundError(savedTask.id);
    }

    this.logger.log({
      message: 'Task created',
      taskId: taskWithRelations.id,
      name: taskWithRelations.name,
    });

    this.eventEmitter.emit(
      TaskCreatedEvent.INTERNAL,
      new TaskCreatedEvent(
        { id: taskWithRelations.createdByActorId },
        taskWithRelations,
      ),
    );
    return this.mapTaskToResult(taskWithRelations);
  }

  async createTaskInThread(
    workspaceId: string,
    input: CreateTaskInThreadInput,
  ): Promise<TaskResult> {
    this.logger.log({
      message: 'Creating task in thread',
      name: input.name,
      executionId: input.executionId,
      runId: input.runId,
    });

    const context = await this.executionContextResolver.resolveContext(
      workspaceId,
      input.executionId,
      input.runId,
    );

    // Enforce that the caller must be the actor in the execution context
    if (context.actorId !== input.createdByActorId) {
      throw new Error(
        `Unauthorized: caller ${input.createdByActorId} is not the actor in execution context (execution=${context.executionId}, run=${context.runId})`,
      );
    }

    // Get the parent task from the execution context
    const parentTaskId = context.parentTaskId;
    // Check before the first write: an execution of a task in another
    // workspace is not found, and leaves no task behind.
    const parentInWorkspace = await this.taskRepository.exists({
      where: { workspaceId, id: parentTaskId },
    });
    if (!parentInWorkspace) {
      throw new TaskNotFoundError(parentTaskId);
    }

    // Create the task using the existing method
    const task = await this.createTask(workspaceId, {
      name: input.name,
      description: input.description,
      assigneeActorId: input.assigneeActorId,
      sessionId: input.sessionId,
      createdByActorId: input.createdByActorId,
      tagNames: input.tagNames,
      dependsOnIds: input.dependsOnIds,
    });

    // Create thread optimistically. If another call created it first,
    // recover by attaching this task to the already-created thread.
    let thread: Awaited<ReturnType<ThreadsService['createThread']>> | null =
      null;
    try {
      thread = await this.threadsService.createThread(workspaceId, {
        createdByActorId: input.createdByActorId,
        parentTaskId,
        taskIds: [task.id],
      });
    } catch (error) {
      if (!(error instanceof ParentTaskThreadAlreadyExistsError)) {
        throw error;
      }

      this.logger.log({
        message:
          'Parent thread was created concurrently, attaching task to existing thread',
        parentTaskId,
        newTaskId: task.id,
      });

      thread = await this.threadsService.findThreadByParentTaskId(workspaceId, parentTaskId);
      if (!thread) {
        throw error;
      }
      await this.threadsService.attachTask(workspaceId, thread.id, task.id);
    }

    if (!thread) {
      throw new Error(
        `Failed to resolve thread for parent task ${parentTaskId}`,
      );
    }

    this.logger.log({
      message: 'Task created in thread',
      taskId: task.id,
      threadId: thread.id,
      executionId: input.executionId,
      runId: input.runId,
    });

    return task;
  }

  async updateTask(
    workspaceId: string,
    taskId: string,
    input: UpdateTaskInput,
    actorId: string,
  ): Promise<TaskResult> {
    this.logger.log({
      message: 'Updating task',
      taskId,
    });

    await this.projectAutoTags.withLockedTask(taskId, async (manager) => {
      const task = await manager.getRepository(TaskEntity).findOne({
        where: { workspaceId, id: taskId },
        relations: [
          'comments',
          'comments.commenterActor',
          'artefacts',
          'inputRequests',
          'tags',
          'dependsOn',
          'assigneeActor',
          'createdByActor',
        ],
      });

      if (!task) {
        throw new TaskNotFoundError(taskId);
      }

      // Apply partial updates
      if (input.name !== undefined) task.name = input.name;
      if (input.description !== undefined) task.description = input.description;
      if (input.sessionId !== undefined)
        task.sessionId = input.sessionId ?? null;

      // Look up actor IDs from slugs for assignee and createdBy
      if (input.assigneeActorId !== undefined) {
        if (input.assigneeActorId === null) {
          task.assigneeActorId = null; // defined but null means they're removing assignee
        } else {
          const assigneeActor = await this.findAssignableActor(
            workspaceId,
            input.assigneeActorId,
          );
          if (!assigneeActor) {
            throw new ActorNotFoundError(input.assigneeActorId);
          }
          task.assigneeActorId = assigneeActor.id;
        }
      }

      const previousProjectTags = new Set(
        task.tags
          .filter((tag) => tag.name.startsWith('project:'))
          .map((tag) => tag.id),
      );

      // Handle tags if provided
      if (input.tagNames !== undefined) {
        if (input.tagNames.length === 0) {
          task.tags = [];
        } else {
          task.tags = await this.metaService.findOrCreateTagEntities(
            workspaceId,
            input.tagNames,
          );
        }
      }

      // Handle dependencies if provided
      if (input.dependsOnIds !== undefined) {
        if (input.dependsOnIds.length === 0) {
          task.dependsOn = [];
        } else {
          const dependencyTasks = await manager
            .getRepository(TaskEntity)
            .findBy({
              workspaceId,
              id: In(input.dependsOnIds),
            });
          throwIfMissing(input.dependsOnIds, dependencyTasks);
          task.dependsOn = dependencyTasks;
        }
      }

      const updatedTask = await manager.getRepository(TaskEntity).save(task);
      if (input.tagNames !== undefined) {
        await this.projectAutoTags.syncTask(
          updatedTask.id,
          task.tags
            .filter(
              (tag) =>
                tag.name.startsWith('project:') &&
                !previousProjectTags.has(tag.id),
            )
            .map((tag) => tag.id),
          task.tags
            .filter((tag) => !tag.name.startsWith('project:'))
            .map((tag) => tag.id),
          manager,
        );
      }
    });

    // Reload with relations to ensure we have updated tags
    const taskWithRelations = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });

    if (!taskWithRelations) {
      throw new TaskNotFoundError(taskId);
    }

    this.logger.log({
      message: 'Task updated',
      taskId: taskWithRelations.id,
    });

    this.eventEmitter.emit(
      TaskUpdatedEvent.INTERNAL,
      new TaskUpdatedEvent({ id: actorId }, taskWithRelations),
    );
    return this.mapTaskToResult(taskWithRelations);
  }

  async assignTask(
    workspaceId: string,
    taskId: string,
    input: AssignTaskInput,
    actorId: string,
  ): Promise<TaskResult> {
    this.logger.log({
      message: 'Assigning task',
      taskId,
      assigneeActorId: input.assigneeActorId,
      sessionId: input.sessionId,
    });

    this.logger.debug(`finding task ${taskId}`);
    const task = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });
    if (!task) {
      this.logger.debug(`task ${taskId} not found`);
      throw new TaskNotFoundError(taskId);
    }
    this.logger.debug(`task ${taskId} found`);

    if (task.assigneeActorId === input.assigneeActorId) {
      // Already assigned, no op
      return this.mapTaskToResult(task);
    }

    // Deleted actors keep their past work but cannot be given new tasks
    if (input.assigneeActorId) {
      const assigneeActor = await this.findAssignableActor(
        workspaceId,
        input.assigneeActorId,
      );
      if (!assigneeActor) {
        throw new ActorNotFoundError(input.assigneeActorId);
      }
    }

    // Update assignee
    task.assigneeActorId = input.assigneeActorId;
    task.assigneeActor = undefined;

    // Update session if any
    if (input.sessionId !== undefined) {
      task.sessionId = input.sessionId || null;
    }
    this.logger.debug(`task ready to save:`, task);
    const assignedTask = await this.taskRepository.save(task);
    this.logger.debug(`saved task: ${assignedTask}`);

    // Reload with relations
    const taskWithRelations = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });
    this.logger.debug(`task from db`, taskWithRelations);

    this.logger.log({
      message: 'Task assigned',
      taskId: assignedTask.id,
      assignee: taskWithRelations?.assignee,
      sessionId: assignedTask.sessionId,
    });

    const thread = await this.threadsService.findThreadByTaskId(taskId);
    if (thread) {
      const isParticipant = thread.participants.some(
        (participant) => participant.id === input.assigneeActorId,
      );
      if (!isParticipant) {
        await this.threadsService.addParticipant(
          thread.id,
          input.assigneeActorId,
        );
      }
    }

    this.eventEmitter.emit(
      TaskAssignedEvent.INTERNAL,
      new TaskAssignedEvent({ id: actorId }, taskWithRelations!),
    );
    return this.mapTaskToResult(taskWithRelations!);
  }

  async deleteTask(
    workspaceId: string,
    taskId: string,
    actorId: string,
  ): Promise<void> {
    this.logger.log({
      message: 'Deleting task',
      taskId,
    });

    const task = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
    });

    if (!task) {
      throw new TaskNotFoundError(taskId);
    }

    // Check if task is a parent of any threads
    const threadsWithParent =
      await this.threadsService.findThreadsByParentTaskId(workspaceId, taskId);
    if (threadsWithParent.length > 0) {
      throw new TaskIsThreadParentError(taskId, threadsWithParent.length);
    }

    await this.taskRepository.softRemove(task);

    this.logger.log({
      message: 'Task deleted',
      taskId,
    });

    this.eventEmitter.emit(
      TaskDeletedEvent.INTERNAL,
      new TaskDeletedEvent({ id: actorId }, taskId, workspaceId),
    );
  }

  async listTasks(
    workspaceId: string,
    input: ListTasksInput,
  ): Promise<ListTasksResult> {
    this.logger.log({
      message: 'Listing tasks',
      filters: {
        assignee: input.assignee,
        sessionId: input.sessionId,
        tag: input.tag,
        idPrefix: input.idPrefix,
        status: input.status,
        updatedAfter: input.updatedAfter,
      },
      page: input.page,
      limit: input.limit,
    });

    const skip = (input.page - 1) * input.limit;

    const result = await this.taskRepository.manager.transaction(
      async (manager) => {
        const taskRepository = manager.getRepository(TaskEntity);

        if (input.status) {
          const queryBuilder = this.createListTasksQuery(
            workspaceId,
            taskRepository,
            input,
          )
            .orderBy('task.updatedAt', 'DESC')
            .skip(skip)
            .take(input.limit);
          const [tasks, total] = await queryBuilder.getManyAndCount();

          return {
            tasks,
            total,
            totalPages: Math.ceil(total / input.limit),
          };
        }

        const tasks: TaskEntity[] = [];
        const totalsByStatus: number[] = [];

        for (const status of Object.values(TaskStatus)) {
          const count = await this.createListTasksQuery(
            workspaceId,
            taskRepository,
            input,
            status,
          ).getCount();
          totalsByStatus.push(count);

          if (count <= skip) {
            continue;
          }

          const statusTasks = await this.createListTasksQuery(
            workspaceId,
            taskRepository,
            input,
            status,
          )
            .orderBy('task.updatedAt', 'DESC')
            .skip(skip)
            .take(input.limit)
            .getMany();
          tasks.push(...statusTasks);
        }

        tasks.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

        return {
          tasks,
          total: totalsByStatus.reduce((sum, count) => sum + count, 0),
          totalPages: Math.max(
            0,
            ...totalsByStatus.map((count) => Math.ceil(count / input.limit)),
          ),
        };
      },
    );

    this.logger.log({
      message: 'Tasks listed',
      count: result.tasks.length,
      total: result.total,
      page: input.page,
    });

    return {
      items: result.tasks.map((task) => this.mapTaskToResult(task)),
      total: result.total,
      page: input.page,
      limit: input.limit,
      totalPages: result.totalPages,
    };
  }

  private createListTasksQuery(
    workspaceId: string,
    taskRepository: Repository<TaskEntity>,
    input: ListTasksInput,
    status?: TaskStatus,
  ): SelectQueryBuilder<TaskEntity> {
    const queryBuilder = taskRepository
      .createQueryBuilder('task')
      .leftJoinAndSelect('task.comments', 'comments')
      .leftJoinAndSelect('comments.commenterActor', 'commenterActor')
      .leftJoinAndSelect('task.artefacts', 'artefacts')
      .leftJoinAndSelect('task.inputRequests', 'inputRequests')
      .leftJoinAndSelect('task.tags', 'tags')
      .leftJoinAndSelect('task.dependsOn', 'dependsOn')
      .leftJoinAndSelect('task.assigneeActor', 'assigneeActor')
      .leftJoinAndSelect('task.createdByActor', 'createdByActor')
      .where('task.workspaceId = :workspaceId', { workspaceId });

    if (input.tag) {
      queryBuilder
        .innerJoin('task.tags', 'filterTag')
        .andWhere('filterTag.name = :tagName', { tagName: input.tag });
    }
    if (input.assignee) {
      queryBuilder.andWhere('assigneeActor.slug = :assignee', {
        assignee: input.assignee,
      });
    }
    if (status ?? input.status) {
      queryBuilder.andWhere('task.status = :status', {
        status: status ?? input.status,
      });
    }
    if (input.updatedAfter) {
      queryBuilder.andWhere('task.updatedAt >= :updatedAfter', {
        updatedAfter: input.updatedAfter,
      });
    }
    if (input.sessionId) {
      queryBuilder.andWhere('task.sessionId = :sessionId', {
        sessionId: input.sessionId,
      });
    }
    if (input.idPrefix) {
      queryBuilder.andWhere('CAST(task.id AS text) LIKE :idPrefix', {
        idPrefix: `${input.idPrefix.toLowerCase()}%`,
      });
    }

    return queryBuilder;
  }

  async getTaskById(workspaceId: string, taskId: string): Promise<TaskResult> {
    const task = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });

    if (!task) {
      throw new TaskNotFoundError(taskId);
    }

    return this.mapTaskToResult(task);
  }

  async addComment(
    workspaceId: string,
    taskId: string,
    input: CreateCommentInput,
  ): Promise<CommentResult> {
    this.logger.log({
      message: 'Adding comment',
      taskId,
    });

    const task = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
    });

    if (!task) {
      throw new TaskNotFoundError(taskId);
    }

    const comment = this.commentRepository.create({
      workspaceId,
      task,
      commenterActorId: input.commenterActorId,
      content: input.content,
    });

    const savedComment = await this.commentRepository.save(comment);

    // Reload with actor relation
    const commentWithRelations = await this.commentRepository.findOne({
      where: { workspaceId, id: savedComment.id },
      relations: ['commenterActor', 'task'],
    });

    this.logger.log({
      message: 'Comment added',
      commentId: savedComment.id,
      taskId,
    });

    this.eventEmitter.emit(
      CommentAddedEvent.INTERNAL,
      new CommentAddedEvent(
        { id: input.commenterActorId },
        commentWithRelations!,
      ),
    );
    return this.mapCommentToResult(commentWithRelations!);
  }

  async addArtefact(
    workspaceId: string,
    taskId: string,
    input: CreateArtefactInput,
    actorId: string,
  ): Promise<ArtefactResult> {
    this.logger.log({
      message: 'Adding artefact',
      taskId,
    });

    const task = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
    });

    if (!task) {
      throw new TaskNotFoundError(taskId);
    }

    // An artefact is identified by its link within a task. Repeated rounds of
    // work (e.g. re-submitting the same PR for review) must not pile up copies,
    // so a duplicate is silently skipped and the existing one is returned.
    const existingArtefact = await this.artefactRepository.findOne({
      where: { workspaceId, taskId, link: input.link },
      relations: ['task'],
      order: { createdAt: 'ASC' },
    });

    if (existingArtefact) {
      this.logger.log({
        message: 'Artefact already exists, skipping',
        artefactId: existingArtefact.id,
        taskId,
      });
      return this.mapArtefactToResult(existingArtefact);
    }

    const artefact = this.artefactRepository.create({
      workspaceId,
      task,
      name: input.name,
      link: input.link,
    });

    const savedArtefact = await this.artefactRepository.save(artefact);

    // Reload with task relation
    const artefactWithRelations = await this.artefactRepository.findOne({
      where: { workspaceId, id: savedArtefact.id },
      relations: ['task'],
    });

    this.logger.log({
      message: 'Artefact added',
      artefactId: savedArtefact.id,
      taskId,
    });

    this.eventEmitter.emit(
      ArtefactAddedEvent.INTERNAL,
      new ArtefactAddedEvent({ id: actorId }, artefactWithRelations!),
    );
    return this.mapArtefactToResult(artefactWithRelations!);
  }

  async changeStatus(
    workspaceId: string,
    taskId: string,
    input: ChangeStatusInput,
    actorId: string,
  ): Promise<TaskResult> {
    this.logger.log({
      message: 'Changing task status',
      taskId,
      status: input.status,
    });

    const task = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });

    if (!task) {
      throw new TaskNotFoundError(taskId);
    }

    // Validate status transition rules
    if (input.status === TaskStatus.IN_PROGRESS && !task.assigneeActorId) {
      throw new InvalidStatusTransitionError(
        task.status,
        input.status,
        'Task must be assigned before moving to in progress',
      );
    }

    if (input.status === TaskStatus.DONE) {
      const hasExistingComments = task.comments?.length > 0;

      if (!input.comment && !hasExistingComments) {
        throw new CommentRequiredError();
      }
    }

    // If changing to DONE and comment is provided, add the comment
    if (input.status === TaskStatus.DONE && input.comment) {
      await this.commentRepository.save(
        this.commentRepository.create({
          workspaceId,
          task,
          commenterActorId: task.assigneeActorId,
          content: input.comment,
        }),
      );
    }

    task.status = input.status;
    const updatedTask = await this.taskRepository.save(task);

    // Reload to get updated comments if any were added
    const taskWithRelations = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });

    if (!taskWithRelations) {
      throw new TaskNotFoundError(taskId);
    }

    this.logger.log({
      message: 'Task status changed',
      taskId,
      status: taskWithRelations.status,
    });

    this.eventEmitter.emit(
      TaskStatusChangedEvent.INTERNAL,
      new TaskStatusChangedEvent({ id: actorId }, taskWithRelations),
    );

    if (this.shouldAutoPrune(taskWithRelations)) {
      await this.autoPruneCompletedTask(
        workspaceId,
        taskWithRelations.id,
        actorId,
      );
    }

    return this.mapTaskToResult(taskWithRelations);
  }

  private shouldAutoPrune(task: TaskEntity): boolean {
    return (
      task.status === TaskStatus.DONE &&
      (task.tags || []).some((tag) => isSystemTagName(tag.name))
    );
  }

  private async autoPruneCompletedTask(
    workspaceId: string,
    taskId: string,
    actorId: string,
  ): Promise<void> {
    const threadsWithParent =
      await this.threadsService.findThreadsByParentTaskId(workspaceId, taskId);
    if (threadsWithParent.length > 0) {
      this.logger.log({
        message: 'Auto-prune skipped because task is a thread parent',
        taskId,
        threadCount: threadsWithParent.length,
      });
      return;
    }

    const task = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
    });
    if (!task) {
      return;
    }

    await this.taskRepository.softRemove(task);

    this.logger.log({
      message: 'Task auto-pruned after completion',
      taskId,
    });

    this.eventEmitter.emit(
      TaskDeletedEvent.INTERNAL,
      new TaskDeletedEvent({ id: actorId }, taskId, workspaceId),
    );
  }

  async addTagToTask(
    workspaceId: string,
    taskId: string,
    input: AddTagInput,
    actorId: string,
  ): Promise<TaskResult> {
    this.logger.log({
      message: 'Adding tag to task',
      taskId,
      tagName: input.name,
    });

    // Resolve the tag before locking the task so parallel additions serialize on
    // the task row, then read its current memberships under that lock.
    const tag = await this.metaService.findOrCreateTagEntity(
      workspaceId,
      input.name,
    );
    const newlyAdded = await this.projectAutoTags.withLockedTask(
      taskId,
      async (manager) => {
        const task = await manager.getRepository(TaskEntity).findOne({
          where: { workspaceId, id: taskId },
          relations: [
            'comments',
            'comments.commenterActor',
            'artefacts',
            'inputRequests',
            'tags',
            'dependsOn',
            'assigneeActor',
            'createdByActor',
          ],
        });

        if (!task) {
          throw new TaskNotFoundError(taskId);
        }

        // Add tag to task if not already present
        const newlyAdded = !task.tags.some((t) => t.id === tag.id);
        if (newlyAdded) {
          task.tags.push(tag);
          await manager.getRepository(TaskEntity).save(task);

          this.logger.log({
            message: 'Tag added to task',
            taskId,
            tagId: tag.id,
          });
        }
        if (tag.name.startsWith('project:')) {
          if (newlyAdded) {
            await this.projectAutoTags.syncTask(taskId, [tag.id], [], manager);
          }
        } else {
          // An explicit add of an existing auto tag makes it a manual tag too.
          await this.projectAutoTags.syncTask(taskId, [], [tag.id], manager);
        }
        return newlyAdded;
      },
    );

    if (newlyAdded)
      await this.metaService.incrementTagUsage(workspaceId, tag.id);

    // Reload with relations
    const taskWithRelations = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });

    if (!taskWithRelations) {
      throw new TaskNotFoundError(taskId);
    }

    this.eventEmitter.emit(
      TaskUpdatedEvent.INTERNAL,
      new TaskUpdatedEvent({ id: actorId }, taskWithRelations),
    );
    return this.mapTaskToResult(taskWithRelations);
  }

  async removeTagFromTask(
    workspaceId: string,
    taskId: string,
    tagId: string,
    actorId: string,
  ): Promise<TaskResult> {
    this.logger.log({
      message: 'Removing tag from task',
      taskId,
      tagId,
    });

    await this.projectAutoTags.withLockedTask(taskId, async (manager) => {
      const task = await manager.getRepository(TaskEntity).findOne({
        where: { workspaceId, id: taskId },
        relations: [
          'comments',
          'comments.commenterActor',
          'artefacts',
          'inputRequests',
          'tags',
          'dependsOn',
          'assigneeActor',
          'createdByActor',
        ],
      });

      if (!task) {
        throw new TaskNotFoundError(taskId);
      }

      task.tags = task.tags.filter((tag) => tag.id !== tagId);
      await manager.getRepository(TaskEntity).save(task);
      await this.projectAutoTags.forgetManualRemoval(taskId, tagId, manager);
      if (
        (
          await this.metaService.getTagById(workspaceId, tagId)
        )?.name.startsWith('project:')
      ) {
        await this.projectAutoTags.syncTask(taskId, [], [], manager);
      }
    });

    this.logger.log({
      message: 'Tag removed from task',
      taskId,
      tagId,
    });

    // Check if tag is now orphaned and clean it up using MetaService
    await this.metaService.cleanupOrphanedTag(workspaceId, tagId);

    // Reload with relations to get updated task
    const taskWithRelations = await this.taskRepository.findOne({
      where: { workspaceId, id: taskId },
      relations: [
        'comments',
        'comments.commenterActor',
        'artefacts',
        'inputRequests',
        'tags',
        'dependsOn',
        'assigneeActor',
        'createdByActor',
      ],
    });

    if (!taskWithRelations) {
      throw new TaskNotFoundError(taskId);
    }

    this.eventEmitter.emit(
      TaskUpdatedEvent.INTERNAL,
      new TaskUpdatedEvent({ id: actorId }, taskWithRelations),
    );
    return this.mapTaskToResult(taskWithRelations);
  }

  /**
   * An active actor that can be given work in the workspace (by id or slug);
   * null if there is none, or it is not a member of the workspace.
   */
  private async findAssignableActor(
    workspaceId: string,
    idOrSlug: string,
  ): Promise<ActorEntity | null> {
    const actor = await this.actorService.getActiveActorByIdOrSlug(
      workspaceId,
      idOrSlug,
    );
    if (!actor) return null;
    return (await this.workspacesService.isMember(workspaceId, actor.id))
      ? actor
      : null;
  }

  private mapTaskToResult(task: TaskEntity): TaskResult {
    if (!task.createdByActor) {
      throw new Error(`Task ${task.id} is missing createdByActor relation`);
    }

    return {
      id: task.id,
      name: task.name,
      description: task.description,
      status: task.status,
      assignee: task.assignee,
      assigneeActor: task.assigneeActor
        ? this.mapActorToResult(task.assigneeActor)
        : null,
      sessionId: task.sessionId,
      comments: task.comments.map((c) => this.mapCommentToResult(c)),
      artefacts: (task.artefacts || []).map((a) => this.mapArtefactToResult(a)),
      inputRequests: (task.inputRequests || []).map((ir) =>
        this.mapInputRequestToResult(ir),
      ),
      tags: (task.tags || []).map((t) => this.mapTagToResult(t)),
      createdByActor: this.mapActorToResult(task.createdByActor),
      dependsOnIds: (task.dependsOn || []).map((t) => t.id),
      rowVersion: task.rowVersion,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      deletedAt: task.deletedAt,
    };
  }

  private mapCommentToResult(comment: CommentEntity): CommentResult {
    return {
      id: comment.id,
      taskId: comment.taskId,
      commenterName: comment.commenterName,
      commenterActor: comment.commenterActor
        ? this.mapActorToResult(comment.commenterActor)
        : null,
      content: comment.content,
      createdAt: comment.createdAt,
    };
  }

  private mapArtefactToResult(artefact: ArtefactEntity): ArtefactResult {
    return {
      id: artefact.id,
      taskId: artefact.taskId,
      name: artefact.name,
      link: artefact.link,
      createdAt: artefact.createdAt,
    };
  }

  private mapActorToResult(actor: ActorEntity): ActorResult {
    return {
      id: actor.id,
      type: actor.type,
      slug: actor.slug,
      displayName: actor.displayName,
      avatarUrl: actor.avatarUrl,
      introduction: actor.introduction,
      deletedAt: actor.deletedAt ?? null,
    };
  }

  private mapTagToResult(tag: TagEntity): TagResult {
    return {
      id: tag.id,
      name: tag.name,
      color: tag.color,
      createdAt: tag.createdAt,
      updatedAt: tag.updatedAt,
    };
  }

  private mapInputRequestToResult(
    inputRequest: InputRequestEntity,
  ): InputRequestResult {
    return {
      id: inputRequest.id,
      taskId: inputRequest.taskId,
      askedByActorId: inputRequest.askedByActorId,
      assignedToActorId: inputRequest.assignedToActorId,
      question: inputRequest.question,
      answer: inputRequest.answer,
      resolvedAt: inputRequest.resolvedAt,
      createdAt: inputRequest.createdAt,
      updatedAt: inputRequest.updatedAt,
    };
  }

  async createInputRequest(
    workspaceId: string,
    input: CreateInputRequestInput,
  ): Promise<InputRequestResult> {
    this.logger.log({
      message: 'Creating input request',
      taskId: input.taskId,
      assignedToActorId: input.assignedToActorId,
    });

    // Get task to find creator if assignedToActorId is not provided
    const task = await this.taskRepository.findOne({
      where: { workspaceId, id: input.taskId },
      relations: ['createdByActor'],
    });

    if (!task) {
      throw new TaskNotFoundError(input.taskId);
    }

    // Default to task creator if assignedToActorId is not provided
    const assignedToActorId = input.assignedToActorId ?? task.createdByActorId;
    if (
      input.assignedToActorId &&
      !(await this.workspacesService.isMember(workspaceId, assignedToActorId))
    ) {
      throw new ActorNotFoundError(assignedToActorId);
    }

    if (input.askedByActorId === assignedToActorId) {
      throw new InputRequestSelfAssignmentError(
        input.askedByActorId,
        assignedToActorId,
      );
    }

    const inputRequest = this.inputRequestRepository.create({
      workspaceId,
      taskId: input.taskId,
      askedByActorId: input.askedByActorId,
      assignedToActorId: assignedToActorId,
      question: input.question,
      answer: null,
      resolvedAt: null,
    });

    try {
      const savedInputRequest =
        await this.inputRequestRepository.save(inputRequest);

      this.logger.log({
        message: 'Input request created',
        inputRequestId: savedInputRequest.id,
        taskId: input.taskId,
        assignedToActorId: assignedToActorId,
      });

      // Reload with relations
      const taskWithRelations = await this.taskRepository.findOne({
        where: { workspaceId, id: input.taskId },
        relations: [
          'comments',
          'comments.commenterActor',
          'inputRequests',
          'tags',
          'dependsOn',
          'assigneeActor',
          'createdByActor',
        ],
      });

      if (!taskWithRelations) {
        throw new TaskNotFoundError(input.taskId);
      }

      this.eventEmitter.emit(
        TaskUpdatedEvent.INTERNAL,
        new TaskUpdatedEvent({ id: input.askedByActorId }, taskWithRelations),
      );
      return this.mapInputRequestToResult(savedInputRequest);
    } catch (error: any) {
      // If save fails, check what entity doesn't exist to provide a proper error message
      this.logger.debug({
        message: 'Input request creation failed, checking entities',
        error: error.message,
      });

      // Check if askedBy actor exists
      const askedByActor = await this.actorRepository.findOne({
        where: { id: input.askedByActorId },
      });
      if (!askedByActor) {
        throw new ActorNotFoundError(input.askedByActorId);
      }

      // Check if assignedTo actor exists
      const assignedToActor = await this.actorRepository.findOne({
        where: { id: assignedToActorId },
      });
      if (!assignedToActor) {
        throw new ActorNotFoundError(assignedToActorId);
      }

      // If all entities exist but save still failed, rethrow the original error
      throw error;
    }
  }

  async answerInputRequest(
    workspaceId: string,
    taskId: string,
    inputRequestId: string,
    input: AnswerInputRequestInput,
    actorId: string,
  ): Promise<InputRequestResult> {
    this.logger.log({
      message: 'Answering input request',
      taskId,
      inputRequestId,
    });

    const inputRequest = await this.inputRequestRepository.findOne({
      where: { workspaceId, id: inputRequestId, taskId },
    });

    if (!inputRequest) {
      throw new InputRequestNotFoundError(taskId, inputRequestId);
    }

    inputRequest.answer = input.answer;
    inputRequest.resolvedAt = new Date();

    const updatedInputRequest =
      await this.inputRequestRepository.save(inputRequest);

    this.logger.log({
      message: 'Input request answered',
      inputRequestId,
      taskId,
    });

    this.eventEmitter.emit(
      InputRequestAnsweredEvent.INTERNAL,
      new InputRequestAnsweredEvent({ id: actorId }, updatedInputRequest),
    );

    return this.mapInputRequestToResult(updatedInputRequest);
  }

  async searchTasks(
    workspaceId: string,
    input: SearchTasksInput,
  ): Promise<TaskSearchResult[]> {
    const results = await this.indexSearchService.search({
      workspaceId,
      query: input.query,
      limit: input.limit,
      types: [SearchResultType.TASK],
    });
    // The index only searches the workspace; checking the rows as well drops
    // a hit whose task was deleted since it was indexed.
    const ids = results.map((result) => result.id);
    const inWorkspace =
      ids.length === 0
        ? new Set<string>()
        : new Set(
            (
              await this.taskRepository.find({
                where: { workspaceId, id: In(ids) },
                select: { id: true },
              })
            ).map((task) => task.id),
          );

    return results
      .filter((result) => inWorkspace.has(result.id))
      .map((result) => ({
        id: result.id,
        name: result.title,
        status:
          typeof result.meta.status === 'string' ? result.meta.status : null,
        score: result.score,
        matchedBy: result.matchedBy,
        matchedOn: result.matchedOn,
        excerpt: result.excerpt,
        excerptIsComplete: result.excerptIsComplete,
        commentId: result.commentId,
        commentAuthor: result.commentAuthor,
      }));
  }
}

/** @throws {TaskNotFoundError} for the first id with no task in `found`. */
function throwIfMissing(ids: string[], found: { id: string }[]): void {
  const foundIds = new Set(found.map((task) => task.id));
  const missing = ids.find((id) => !foundIds.has(id));
  if (missing) {
    throw new TaskNotFoundError(missing);
  }
}
